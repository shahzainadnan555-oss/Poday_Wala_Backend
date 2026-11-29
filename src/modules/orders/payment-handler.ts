/**
 * ORDER payment purpose handler - OWNER: COMMERCE (registered in ./register.ts).
 *
 * resolvePayable: the OrderGroup (referenceId) must belong to the payer, be AWAITING_PAYMENT and not
 *   expired; amount = group total. If an earlier attempt failed and its stock was released, the stock is
 *   reserved again first (409 OUT_OF_STOCK + checkout cancelled when that is no longer possible).
 * onSucceeded (inside the PAYMENTS transaction, idempotent by OrderGroup.paymentId):
 *   group PAID, orders PAID (+ status events, delivery estimates), one CommissionRecord PENDING per order
 *   (gross = items + delivery, commission snapshot from checkout), sold counts, and one balanced ledger
 *   PAYMENT_CAPTURE: Dr GATEWAY_CLEARING (amount captured) / Cr SUPPLIER_PAYABLE net per order (party =
 *   supplier user) / Cr PLATFORM_COMMISSION_REVENUE (commission minus any platform-funded discount).
 *   Edge cases never throw (the money is real): a payment that arrives after the checkout expired is
 *   accepted when the stock can be reserved again; otherwise (sold out / cancelled / duplicate payment)
 *   the amount is booked to CUSTOMER_REFUNDS and a full refund is requested.
 * onFailed: releases the reserved stock (unless another attempt is still pending); the group stays
 *   AWAITING_PAYMENT until it expires so the customer can retry with another method.
 * onRefunded (called by PAYMENTS' completeRefund AFTER it posted the REFUND ledger reversal and reduced the
 *   commission records pro rata - payments/refunds.ts): marks the refunded orders REFUNDED (linked by
 *   Order.refundId, a full refund of the payment, or an exact REFUND_PENDING order amount), releases stock if
 *   not shipped and sets the group REFUNDED or PARTIALLY_REFUNDED. When the refund belongs to specific orders,
 *   attributeRefundToOrders() moves the reversal onto exactly those orders' suppliers (commission records
 *   REVERSED, others restored; an ADJUSTMENT ledger transaction for the difference) - PAYMENTS spreads a
 *   partial refund over every supplier of a multi-supplier checkout. The correction is difference-based, so
 *   it is a no-op once PAYMENTS attributes refunds exactly. PAYMENTS notifies payer and payees.
 * Discount codes applied at checkout are redeemed here (promotions/discounts.ts recordDiscountRedemption).
 * Supplier notifications are sent after the PAYMENTS transaction commits (whenCommitted); PAYMENTS sends the
 * customer's "Payment successful".
 */
import { z } from 'zod';

import { audit } from '../../lib/audit';
import { prisma, type OrderStatus, type Payment, type PaymentMethod, type Prisma, type Refund, type Tx } from '../../lib/db';
import { AppError, notFound } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { allocateProportionally, applyBps, formatPKR } from '../../lib/money';
import { postLedgerTransaction, type LedgerEntryInput } from '../finance/ledger';
import { notify } from '../notifications/service';
import type { PaymentPurposeHandler } from '../payments/registry';
import { recordDiscountRedemption } from '../promotions/discounts';
import { formatQty } from '../suppliers/rules';
import { addKarachiDays, karachiDayStart } from '../suppliers/time';
import { variantDisplayName } from '../suppliers/variants';
import { notifySupplier, whenCommitted } from './notify';
import { requestOrderRefund } from './refunds';
import { reReserveOrdersStock, releaseOrderStock } from './stock';

const groupInclude = {
  orders: {
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: {
      items: { select: { productId: true, variantId: true, quantity: true, productName: true, variantLabel: true, color: true, unitLabel: true } },
      supplier: { select: { userId: true, businessName: true } },
      commissionRecords: true,
    },
  },
} satisfies Prisma.OrderGroupInclude;

type LockedGroup = Prisma.OrderGroupGetPayload<{ include: typeof groupInclude }>;
type GroupOrder = LockedGroup['orders'][number];

const METHOD_LABEL: Record<PaymentMethod, string> = { JAZZCASH: 'JazzCash', EASYPAISA: 'Easypaisa', RAAST: 'Raast', CARD: 'Card' };
const SHIPPED: ReadonlySet<OrderStatus> = new Set<OrderStatus>(['OUT_FOR_DELIVERY', 'DELIVERED', 'COMPLETED']);
const isUuid = (value: string) => z.uuid().safeParse(value).success;

/** Locks the group row (FOR UPDATE) and loads it with orders. */
async function lockGroup(tx: Tx, groupId: string): Promise<LockedGroup | null> {
  if (!isUuid(groupId)) return null;
  const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "OrderGroup" WHERE "id" = ${groupId}::uuid FOR UPDATE`;
  if (!rows[0]) return null;
  return tx.orderGroup.findUnique({ where: { id: groupId }, include: groupInclude });
}

/** "Snake Plant · Medium" of the line that could not be re-reserved. */
function soldOutName(orders: readonly GroupOrder[], reserved: { productId: string; variantId?: string | null }): string {
  const items = orders.flatMap((order) => order.items);
  const item =
    items.find((candidate) => candidate.productId === reserved.productId && (candidate.variantId ?? null) === (reserved.variantId ?? null)) ??
    items.find((candidate) => candidate.productId === reserved.productId);
  return item ? variantDisplayName(item.productName, item.variantLabel, item.color) : 'An item';
}

/** Unit short labels that read naturally as a plain count ("Rose × 3"). */
const COUNT_LABELS: ReadonlySet<string> = new Set(['plant', 'pc', 'piece']);

/** "Snake Plant · Medium × 2, Rose × 1 and 2 more" for supplier notifications. */
function itemsSummary(items: GroupOrder['items']): string {
  const parts = items
    .slice(0, 3)
    .map((item) => `${variantDisplayName(item.productName, item.variantLabel, item.color)} × ${formatQty(item.quantity)}${COUNT_LABELS.has(item.unitLabel) ? '' : ` ${item.unitLabel}`}`);
  const more = items.length - parts.length;
  return more > 0 ? `${parts.join(', ')} and ${more} more` : parts.join(', ');
}

function grossOf(order: Pick<GroupOrder, 'subtotal' | 'deliveryFee'>): number {
  return order.subtotal + order.deliveryFee;
}

function commissionOf(order: Pick<GroupOrder, 'subtotal' | 'deliveryFee' | 'commissionAmount' | 'commissionRateBps'>): number {
  return order.commissionAmount ?? applyBps(grossOf(order), order.commissionRateBps);
}

function orderRoute(group: { id: string; orders: ReadonlyArray<{ id: string }> }): string {
  return group.orders.length === 1 && group.orders[0] ? `/order/${group.orders[0].id}` : `/orders?groupId=${group.id}`;
}

// ---------------------------------------------------------------------------------------------------
// resolvePayable
// ---------------------------------------------------------------------------------------------------

async function resolvePayable({ referenceId, userId }: { referenceId: string; userId: string }): Promise<{ amount: number; description: string }> {
  if (!isUuid(referenceId)) throw notFound('Order not found.');
  const group = await prisma.orderGroup.findUnique({ where: { id: referenceId }, include: groupInclude });
  if (!group || group.customerId !== userId) throw notFound('Order not found.');
  if (group.status === 'PAID' || group.status === 'PARTIALLY_REFUNDED' || group.status === 'REFUNDED') {
    throw new AppError('ALREADY_PAID', 'This order has already been paid.', { statusCode: 409 });
  }
  if (group.status === 'CANCELLED') throw new AppError('ORDER_CANCELLED', 'This order was cancelled.', { statusCode: 409 });
  const now = new Date();
  if (group.status === 'EXPIRED' || (group.expiresAt && group.expiresAt.getTime() <= now.getTime())) {
    throw new AppError('CHECKOUT_EXPIRED', 'The time to pay for this order has run out. Please place your order again.', { statusCode: 409 });
  }

  if (group.orders.some((order) => order.stockReleasedAt !== null)) {
    const outcome = await prisma.$transaction(async (tx) => {
      const locked = await lockGroup(tx, group.id);
      if (!locked || locked.status !== 'AWAITING_PAYMENT') return { ok: false as const, reason: 'STATE' as const };
      const reserved = await reReserveOrdersStock(tx, locked.orders, userId);
      if (reserved.ok) return { ok: true as const };
      const name = soldOutName(locked.orders, reserved);
      const reason = `${name} sold out before payment`;
      await tx.orderGroup.update({ where: { id: locked.id }, data: { status: 'CANCELLED' } });
      for (const order of locked.orders) {
        await tx.order.update({ where: { id: order.id }, data: { status: 'CANCELLED', cancelledAt: now, cancelledReason: reason } });
        await tx.orderStatusEvent.create({ data: { orderId: order.id, fromStatus: order.status, toStatus: 'CANCELLED', actorUserId: null, note: reason } });
      }
      return { ok: false as const, reason: 'STOCK' as const, name };
    });
    if (!outcome.ok) {
      if (outcome.reason === 'STOCK') {
        throw new AppError('OUT_OF_STOCK', `Sorry, ${outcome.name} sold out while your payment was pending, so this order was cancelled. Please order again.`, {
          statusCode: 409,
        });
      }
      throw new AppError('CHECKOUT_EXPIRED', 'This order can no longer be paid. Please place your order again.', { statusCode: 409 });
    }
  }

  const itemCount = group.orders.reduce((sum, order) => sum + order.items.length, 0);
  return {
    amount: group.total,
    description: `Poday Wala order ${group.ref}: ${itemCount} item${itemCount === 1 ? '' : 's'}`,
  };
}

// ---------------------------------------------------------------------------------------------------
// onSucceeded
// ---------------------------------------------------------------------------------------------------

async function capture(tx: Tx, group: LockedGroup, payment: Payment): Promise<void> {
  const paidAt = payment.paidAt ?? new Date();
  const orders = group.orders;
  const totals = orders.map((order) => ({ discount: order.discount, total: order.total }));
  let groupTotal = group.total;
  let groupDiscount = group.discountTotal;
  if (payment.amount < group.total && orders.length > 0) {
    // A discount applied at payment time (platform-funded): reflect it on the orders.
    const extra = group.total - payment.amount;
    const parts = allocateProportionally(
      extra,
      orders.map((order) => Math.max(order.total, 0)),
    );
    orders.forEach((order, index) => {
      const part = parts[index] ?? 0;
      totals[index] = { discount: order.discount + part, total: order.total - part };
    });
    groupTotal = payment.amount;
    groupDiscount += extra;
  } else if (payment.amount > group.total) {
    logger.error({ paymentId: payment.id, groupId: group.id, amount: payment.amount, total: group.total }, 'ORDER payment exceeds the order total; excess booked to CUSTOMER_REFUNDS');
  }

  await tx.orderGroup.update({ where: { id: group.id }, data: { status: 'PAID', paidAt, paymentId: payment.id, total: groupTotal, discountTotal: groupDiscount } });

  const entries: LedgerEntryInput[] = [{ account: 'GATEWAY_CLEARING', debit: payment.amount }];
  let grossTotal = 0;
  let commissionTotal = 0;
  for (const [index, order] of orders.entries()) {
    const gross = grossOf(order);
    const commission = commissionOf(order);
    const net = gross - commission;
    grossTotal += gross;
    commissionTotal += commission;
    await tx.order.update({
      where: { id: order.id },
      data: {
        status: 'PAID',
        paidAt,
        discount: totals[index]?.discount ?? order.discount,
        total: totals[index]?.total ?? order.total,
        cancelledAt: null,
        cancelledReason: null,
        ...(order.deliveryEtaDays !== null ? { estimatedDeliveryDate: addKarachiDays(karachiDayStart(paidAt), order.deliveryEtaDays) } : {}),
      },
    });
    await tx.orderStatusEvent.create({
      data: { orderId: order.id, fromStatus: order.status, toStatus: 'PAID', actorUserId: null, note: `Payment received (${METHOD_LABEL[payment.method]}${payment.isSimulated ? ', test mode' : ''})` },
    });
    await tx.commissionRecord.create({
      data: {
        kind: 'PRODUCT',
        orderId: order.id,
        paymentId: payment.id,
        partyUserId: order.supplier.userId,
        grossAmount: gross,
        rateBps: order.commissionRateBps,
        commissionAmount: commission,
        netAmount: net,
        status: 'PENDING',
      },
    });
    for (const productId of new Set(order.items.map((item) => item.productId))) {
      await tx.product.update({ where: { id: productId }, data: { soldCount: { increment: 1 } } });
    }
    if (net > 0) entries.push({ account: 'SUPPLIER_PAYABLE', credit: net, partyUserId: order.supplier.userId });
  }
  const discount = Math.max(0, grossTotal - payment.amount);
  const excess = Math.max(0, payment.amount - grossTotal);
  const platform = commissionTotal - discount;
  if (platform > 0) entries.push({ account: 'PLATFORM_COMMISSION_REVENUE', credit: platform });
  if (platform < 0) entries.push({ account: 'PLATFORM_COMMISSION_REVENUE', debit: -platform });
  if (excess > 0) entries.push({ account: 'CUSTOMER_REFUNDS', credit: excess });
  await postLedgerTransaction(tx, {
    type: 'PAYMENT_CAPTURE',
    paymentId: payment.id,
    description: `Order payment ${group.ref} (${orders.length} order${orders.length === 1 ? '' : 's'})`,
    entries,
  });
  if (group.discountCodeId && group.discountTotal > 0) {
    await recordDiscountRedemption(tx, { codeId: group.discountCodeId, userId: group.customerId, amount: group.discountTotal, paymentId: payment.id, orderGroupId: group.id });
  }

  whenCommitted(
    `order-paid:${group.id}`,
    async () => (await prisma.orderGroup.findUnique({ where: { id: group.id }, select: { paymentId: true } }))?.paymentId === payment.id,
    async () => {
      for (const order of orders) {
        await notifySupplier(
          { id: order.id, ref: order.ref, supplierUserId: order.supplier.userId },
          'NEW_ORDER',
          'New paid order',
          `Order ${order.ref}: ${itemsSummary(order.items)} - ${formatPKR(grossOf(order))}. Please confirm it.`,
        );
      }
      // ENGAGEMENT: the customer's order-centred confirmation (PAYMENTS sends the payment receipt separately).
      await notify({
        userId: group.customerId,
        type: 'ORDER_PLACED',
        title: 'Order placed',
        body:
          orders.length === 1
            ? `Your order ${orders[0]?.ref ?? group.ref} is paid and on its way to the Poday Wala team. We'll let you know when it's confirmed.`
            : `Your ${orders.length} orders (${group.ref}) are paid and on their way to the Poday Wala team. We'll let you know when each one is confirmed.`,
        data: { route: orderRoute(group), groupId: group.id, ...(orders.length === 1 && orders[0] ? { orderId: orders[0].id } : {}) },
        category: 'ORDERS',
      });
    },
  );
}

/** The money was captured but the order cannot be fulfilled: book it as owed to the customer and refund it. */
async function refundWholePayment(tx: Tx, group: LockedGroup, payment: Payment, reason: string): Promise<void> {
  const now = new Date();
  await tx.orderGroup.update({ where: { id: group.id }, data: { status: 'PAID', paidAt: payment.paidAt ?? now, paymentId: payment.id } });
  for (const order of group.orders) {
    await releaseOrderStock(tx, order.id, null, reason);
    await tx.order.update({
      where: { id: order.id },
      data: { status: 'REFUND_PENDING', cancelledAt: order.cancelledAt ?? now, cancelledReason: order.cancelledReason ?? reason, refundRequestedAt: now },
    });
    await tx.orderStatusEvent.create({
      data: { orderId: order.id, fromStatus: order.status, toStatus: 'REFUND_PENDING', actorUserId: null, note: `${reason}. A full refund was requested.` },
    });
  }
  await postLedgerTransaction(tx, {
    type: 'PAYMENT_CAPTURE',
    paymentId: payment.id,
    description: `Order payment ${group.ref} received after the order could no longer be fulfilled - owed back to the customer`,
    entries: [
      { account: 'GATEWAY_CLEARING', debit: payment.amount },
      { account: 'CUSTOMER_REFUNDS', credit: payment.amount },
    ],
  });
  await audit({ action: 'orders.payment.unfulfillable', entityType: 'OrderGroup', entityId: group.id, after: { paymentId: payment.id, amount: payment.amount, reason } }, tx);
  const orderIds = group.orders.map((order) => order.id);
  whenCommitted(
    `order-refund-whole:${group.id}`,
    async () => (await prisma.orderGroup.findUnique({ where: { id: group.id }, select: { paymentId: true } }))?.paymentId === payment.id,
    async () => {
      await requestOrderRefund({ paymentId: payment.id, amount: payment.amount, reason, requestedByUserId: payment.payerUserId, orderIds, ref: group.ref });
      await notify({
        userId: group.customerId,
        type: 'ORDER_REFUND_PENDING',
        title: 'Order could not be completed',
        body: `${reason}. A full refund of ${formatPKR(payment.amount)} for order ${group.ref} has been requested.`,
        data: { route: orderRoute(group), groupId: group.id },
        category: 'ORDERS',
      });
    },
  );
}

/** A second successful payment for an already-paid checkout: book it as owed back and refund it. */
async function duplicatePayment(tx: Tx, group: LockedGroup, payment: Payment): Promise<void> {
  const existing = await tx.ledgerTransaction.findFirst({ where: { paymentId: payment.id, type: 'PAYMENT_CAPTURE' }, select: { id: true } });
  if (existing) return; // already handled (idempotent)
  await postLedgerTransaction(tx, {
    type: 'PAYMENT_CAPTURE',
    paymentId: payment.id,
    description: `Duplicate payment for order ${group.ref} - owed back to the customer`,
    entries: [
      { account: 'GATEWAY_CLEARING', debit: payment.amount },
      { account: 'CUSTOMER_REFUNDS', credit: payment.amount },
    ],
  });
  await audit({ action: 'orders.payment.duplicate', entityType: 'OrderGroup', entityId: group.id, after: { paymentId: payment.id, amount: payment.amount, paidBy: group.paymentId } }, tx);
  logger.warn({ groupId: group.id, paymentId: payment.id }, 'Duplicate ORDER payment received; refund requested');
  whenCommitted(
    `order-duplicate:${payment.id}`,
    async () => (await prisma.ledgerTransaction.count({ where: { paymentId: payment.id, type: 'PAYMENT_CAPTURE' } })) > 0,
    async () => {
      await requestOrderRefund({ paymentId: payment.id, amount: payment.amount, reason: `Duplicate payment for order ${group.ref}`, requestedByUserId: payment.payerUserId, orderIds: [], ref: group.ref });
      await notify({
        userId: group.customerId,
        type: 'DUPLICATE_PAYMENT_REFUND',
        title: 'Duplicate payment',
        body: `Order ${group.ref} was already paid, so your extra payment of ${formatPKR(payment.amount)} will be refunded.`,
        data: { route: orderRoute(group), groupId: group.id },
        category: 'PAYMENTS',
      });
    },
  );
}

async function onSucceeded(tx: Tx, payment: Payment): Promise<void> {
  const group = await lockGroup(tx, payment.referenceId);
  if (!group) {
    logger.error({ paymentId: payment.id, referenceId: payment.referenceId }, 'ORDER payment succeeded for an unknown order group');
    return;
  }
  if (group.paymentId === payment.id) return; // already processed
  if (group.paymentId) return duplicatePayment(tx, group, payment);
  if (group.status === 'AWAITING_PAYMENT' || group.status === 'EXPIRED') {
    const reserved = await reReserveOrdersStock(tx, group.orders, null);
    if (reserved.ok) {
      const fresh = await tx.orderGroup.findUniqueOrThrow({ where: { id: group.id }, include: groupInclude });
      return capture(tx, fresh, payment);
    }
    const name = soldOutName(group.orders, reserved);
    return refundWholePayment(tx, group, payment, `${name} sold out before your payment was confirmed`);
  }
  return refundWholePayment(tx, group, payment, group.status === 'CANCELLED' ? 'The order was cancelled before the payment was confirmed' : 'The order could not be completed');
}

// ---------------------------------------------------------------------------------------------------
// onFailed
// ---------------------------------------------------------------------------------------------------

async function onFailed(tx: Tx, payment: Payment): Promise<void> {
  const group = await lockGroup(tx, payment.referenceId);
  if (!group || group.status !== 'AWAITING_PAYMENT') return;
  const otherAttempts = await tx.payment.count({
    where: { purpose: 'ORDER', referenceId: group.id, status: { in: ['PENDING', 'PROCESSING'] }, id: { not: payment.id } },
  });
  if (otherAttempts > 0) return;
  for (const order of group.orders) {
    await releaseOrderStock(tx, order.id, null, 'Payment did not go through - stock released until the customer pays');
  }
}

// ---------------------------------------------------------------------------------------------------
// onRefunded
// ---------------------------------------------------------------------------------------------------

async function onRefunded(tx: Tx, payment: Payment, refund: Refund): Promise<void> {
  const group = await lockGroup(tx, payment.referenceId);
  if (!group || group.paymentId !== payment.id) return; // e.g. refund of an unapplied / duplicate payment - nothing to update

  let targets = group.orders.filter((order) => order.refundId === refund.id);
  if (targets.length > 0) {
    const linkedTotal = targets.reduce((sum, order) => sum + order.total, 0);
    if (refund.amount < linkedTotal) {
      logger.warn({ refundId: refund.id, amount: refund.amount, linkedTotal }, 'Refund is smaller than the linked orders; treating it as a partial refund');
      targets = [];
    }
  } else {
    const others = await tx.refund.aggregate({
      where: { paymentId: payment.id, status: 'COMPLETED', id: { not: refund.id } },
      _sum: { amount: true },
    });
    const refundedTotal = (others._sum.amount ?? 0) + refund.amount;
    if (refundedTotal >= payment.amount) {
      targets = group.orders.filter((order) => order.status !== 'REFUNDED');
    } else {
      const match = group.orders
        .filter((order) => order.status === 'REFUND_PENDING' && order.total === refund.amount && order.refundId === null)
        .sort((a, b) => (a.refundRequestedAt?.getTime() ?? 0) - (b.refundRequestedAt?.getTime() ?? 0))[0];
      targets = match ? [match] : [];
    }
  }

  for (const order of targets) {
    if (order.status === 'REFUNDED') continue;
    const moved = await tx.order.updateMany({ where: { id: order.id, status: order.status }, data: { status: 'REFUNDED', refundId: order.refundId ?? refund.id } });
    if (moved.count === 0) continue;
    if (!SHIPPED.has(order.status)) await releaseOrderStock(tx, order.id, null, 'Order refunded');
    await tx.orderStatusEvent.create({
      data: { orderId: order.id, fromStatus: order.status, toStatus: 'REFUNDED', actorUserId: null, note: `Refund of ${formatPKR(order.total)} completed` },
    });
    if (order.status !== 'REFUND_PENDING') {
      for (const productId of new Set(order.items.map((item) => item.productId))) {
        await tx.product.updateMany({ where: { id: productId, soldCount: { gt: 0 } }, data: { soldCount: { decrement: 1 } } });
      }
    }
  }

  await attributeRefundToOrders(tx, payment, refund, group, targets);

  const statuses = await tx.order.findMany({ where: { groupId: group.id }, select: { status: true } });
  const allRefunded = statuses.every((row) => row.status === 'REFUNDED');
  await tx.orderGroup.update({ where: { id: group.id }, data: { status: allRefunded ? 'REFUNDED' : 'PARTIALLY_REFUNDED' } });
}

/**
 * Makes a refund that belongs to specific orders reverse exactly those orders (see module doc).
 * Safe to skip: it does nothing when the refund is not attributable, when an earlier refund of the payment was
 * not attributable (record values no longer follow from the order snapshots) or when any commission record is
 * already part of a settlement (finance adjusts those).
 */
async function attributeRefundToOrders(tx: Tx, payment: Payment, refund: Refund, group: LockedGroup, targets: readonly GroupOrder[]): Promise<void> {
  if (targets.length === 0) return;
  const total = targets.reduce((sum, order) => sum + order.total, 0);
  if (total !== refund.amount) return;
  const earlier = await tx.refund.findMany({ where: { paymentId: payment.id, status: 'COMPLETED', id: { not: refund.id } }, select: { id: true } });
  const linkedRefundIds = new Set(group.orders.map((order) => order.refundId).filter((id): id is string => id !== null));
  if (earlier.some((row) => !linkedRefundIds.has(row.id))) {
    logger.warn({ refundId: refund.id, paymentId: payment.id }, 'Earlier refunds were not order-specific; keeping the pro-rata refund allocation');
    return;
  }
  const records = await tx.commissionRecord.findMany({ where: { paymentId: payment.id }, select: { id: true, orderId: true, status: true, grossAmount: true, commissionAmount: true, netAmount: true, settlementId: true, reversedAt: true } });
  // Orders without a commission record were never captured as supplier sales (money booked as owed back).
  if (targets.some((order) => !records.some((record) => record.orderId === order.id))) return;
  if (records.some((record) => record.settlementId !== null)) {
    logger.warn({ refundId: refund.id, paymentId: payment.id }, 'Commission records already in a settlement; keeping the pro-rata refund allocation for finance');
    return;
  }

  // 1) Commission records: refunded orders fully reversed, every other order back to its checkout snapshot.
  const targetIds = new Set(targets.map((order) => order.id));
  const now = new Date();
  for (const order of group.orders) {
    const record = records.find((row) => row.orderId === order.id);
    if (!record) continue;
    if (targetIds.has(order.id) || order.status === 'REFUNDED') {
      if (record.status !== 'REVERSED' || record.grossAmount !== 0) {
        await tx.commissionRecord.update({ where: { id: record.id }, data: { grossAmount: 0, commissionAmount: 0, netAmount: 0, status: 'REVERSED', reversedAt: record.reversedAt ?? now } });
      }
    } else {
      const gross = grossOf(order);
      const commission = commissionOf(order);
      if (record.grossAmount !== gross || record.commissionAmount !== commission || record.netAmount !== gross - commission || record.status === 'REVERSED') {
        await tx.commissionRecord.update({
          where: { id: record.id },
          data: {
            grossAmount: gross,
            commissionAmount: commission,
            netAmount: gross - commission,
            ...(record.status === 'REVERSED' ? { status: order.status === 'COMPLETED' ? 'EARNED' : 'PENDING', reversedAt: null } : {}),
          },
        });
      }
    }
  }

  // 2) Ledger: compare PAYMENTS' REFUND entries for this refund with the exact reversal of the target orders.
  const refundTxns = await tx.ledgerTransaction.findMany({ where: { refundId: refund.id, type: 'REFUND' }, include: { entries: true } });
  if (refundTxns.length === 0) return;
  const key = (account: string, party: string | null) => `${account}|${party ?? ''}`;
  const actual = new Map<string, number>();
  for (const entry of refundTxns.flatMap((txn) => txn.entries)) {
    const k = key(entry.account, entry.partyUserId);
    actual.set(k, (actual.get(k) ?? 0) + entry.debit - entry.credit);
  }
  const expected = new Map<string, number>();
  let platform = 0;
  for (const order of targets) {
    const net = grossOf(order) - commissionOf(order);
    const k = key('SUPPLIER_PAYABLE', order.supplier.userId);
    expected.set(k, (expected.get(k) ?? 0) + net);
    platform += commissionOf(order) - order.discount;
  }
  expected.set(key('PLATFORM_COMMISSION_REVENUE', null), platform);
  expected.set(key('GATEWAY_CLEARING', null), -total);
  const entries: LedgerEntryInput[] = [];
  for (const k of new Set([...actual.keys(), ...expected.keys()])) {
    const diff = (expected.get(k) ?? 0) - (actual.get(k) ?? 0);
    if (diff === 0) continue;
    const [account, party] = k.split('|') as [LedgerEntryInput['account'], string];
    entries.push({ account, partyUserId: party || null, ...(diff > 0 ? { debit: diff } : { credit: -diff }) });
  }
  if (entries.length < 2) return;
  await postLedgerTransaction(tx, {
    type: 'ADJUSTMENT',
    paymentId: payment.id,
    refundId: refund.id,
    description: `Refund ${refund.ref} attributed to ${targets.map((order) => order.ref).join(', ')}`,
    entries,
  });
}

/** The ORDER purpose handler (registered in ./register.ts). */
export const orderPaymentHandler: PaymentPurposeHandler = { resolvePayable, onSucceeded, onFailed, onRefunded };
