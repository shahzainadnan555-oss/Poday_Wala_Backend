/**
 * Orders service - OWNER: COMMERCE. Customer orders and supplier order management.
 *
 * Supplier transition map (strict, one step at a time):
 *   PAID → CONFIRMED → PROCESSING → OUT_FOR_DELIVERY → DELIVERED
 *   CANCELLED from PAID / CONFIRMED / PROCESSING only, with a reason; the order then becomes
 *   REFUND_PENDING (stock released, full refund of the order total requested - ./refunds.ts).
 * Customer:
 *   cancel - AWAITING_PAYMENT: the whole unpaid checkout is cancelled (blocked while a payment is in
 *            progress); PAID: that order is cancelled and refunded as above; later: not possible.
 *   confirm-received - DELIVERED (or OUT_FOR_DELIVERY when the goods arrived before the supplier updated
 *            the status) → COMPLETED; the commission becomes EARNED.
 * Every state change uses a conditional UPDATE on the expected current status (409 when it changed),
 * writes an OrderStatusEvent and notifies the other party after commit.
 */
import { audit } from '../../lib/audit';
import { prisma, type CommissionStatus, type OrderGroupStatus, type OrderStatus, type Prisma, type SupplierProfile, type Tx } from '../../lib/db';
import { AppError, badRequest, conflict, notFound } from '../../lib/errors';
import { paginated, type Paginated } from '../../lib/http';
import { logger } from '../../lib/logger';
import { formatPKR } from '../../lib/money';
import { getSetting } from '../../lib/settings';
import { supplierSummarySelect } from '../suppliers/dto';
import { karachiDayStart, karachiStartOfDateKey } from '../suppliers/time';
import {
  earningsOf,
  orderGroupInclude,
  orderItemsInclude,
  readAddressSnapshot,
  toOrderGroupDTO,
  toOrderItemDTO,
  toOrderSummaryDTO,
  toTimeline,
  type AddressSnapshotDTO,
  type OrderEarningsDTO,
  type OrderGroupDTO,
  type OrderItemDTO,
  type OrderPaymentDTO,
  type OrderRefundDTO,
  type OrderSummaryDTO,
  type TimelineEventDTO,
} from './dto';
import { getHouse } from '../../lib/house';
import { notifyCustomerCancelled, notifyCustomerStatus, notifySupplier } from './notify';
import { requestOrderRefund } from './refunds';
import type { SupplierOrderStatusInput } from './schemas';
import { releaseOrderStock } from './stock';

/** Default days after delivery before an order completes automatically (setting orders.autoCompleteDays). */
export const DEFAULT_AUTO_COMPLETE_DAYS = 3;

/** Fulfilment transitions (Poday Wala staff; see module doc). */
export const FULFILMENT_TRANSITIONS: Readonly<Partial<Record<OrderStatus, readonly OrderStatus[]>>> = {
  PAID: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['PROCESSING', 'CANCELLED'],
  PROCESSING: ['OUT_FOR_DELIVERY', 'CANCELLED'],
  OUT_FOR_DELIVERY: ['DELIVERED'],
};
/** @deprecated alias of {@link FULFILMENT_TRANSITIONS}. */
export const SUPPLIER_ORDER_TRANSITIONS = FULFILMENT_TRANSITIONS;

const STATUS_WORD: Record<OrderStatus, string> = {
  AWAITING_PAYMENT: 'awaiting payment',
  PAID: 'paid',
  CONFIRMED: 'confirmed',
  PROCESSING: 'being prepared',
  OUT_FOR_DELIVERY: 'out for delivery',
  DELIVERED: 'delivered',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
  REFUND_PENDING: 'waiting for a refund',
  REFUNDED: 'refunded',
};

/** Days after delivery before auto-completion. */
export async function autoCompleteDays(): Promise<number> {
  const days = await getSetting('orders.autoCompleteDays', DEFAULT_AUTO_COMPLETE_DAYS);
  return Number.isInteger(days) && days >= 1 && days <= 30 ? days : DEFAULT_AUTO_COMPLETE_DAYS;
}

function plusDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

// ---------------------------------------------------------------------------------------------------
// Shared loaders
// ---------------------------------------------------------------------------------------------------

const orderDetailInclude = {
  supplier: { select: supplierSummarySelect },
  items: orderItemsInclude,
  group: true,
  statusEvents: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
} satisfies Prisma.OrderInclude;

type OrderDetailRow = Prisma.OrderGetPayload<{ include: typeof orderDetailInclude }>;

async function paymentOf(groupId: string, paymentId: string | null): Promise<OrderPaymentDTO | null> {
  const payment = await prisma.payment.findFirst({
    where: paymentId ? { id: paymentId } : { purpose: 'ORDER', referenceId: groupId },
    orderBy: { createdAt: 'desc' },
    select: { id: true, ref: true, status: true, method: true, amount: true, paidAt: true, isSimulated: true },
  });
  if (!payment) return null;
  return {
    id: payment.id,
    ref: payment.ref,
    status: payment.status,
    method: payment.method,
    amount: payment.amount,
    paidAt: payment.paidAt?.toISOString() ?? null,
    isSimulated: payment.isSimulated,
  };
}

async function invoiceIdOf(groupId: string): Promise<string | null> {
  const invoice = await prisma.invoice.findFirst({ where: { purpose: 'ORDER', referenceId: groupId }, select: { id: true }, orderBy: { issuedAt: 'desc' } });
  return invoice?.id ?? null;
}

async function refundOf(order: { status: OrderStatus; total: number; refundId: string | null; refundRequestedAt: Date | null }): Promise<OrderRefundDTO | null> {
  if (order.refundId) {
    const refund = await prisma.refund.findUnique({ where: { id: order.refundId }, select: { status: true, amount: true, createdAt: true } });
    if (refund) return { status: refund.status, amount: refund.amount, requestedAt: refund.createdAt.toISOString(), refundId: order.refundId };
  }
  if (order.status === 'REFUND_PENDING') return { status: 'PENDING', amount: order.total, requestedAt: order.refundRequestedAt?.toISOString() ?? null, refundId: null };
  if (order.status === 'REFUNDED') return { status: 'COMPLETED', amount: order.total, requestedAt: order.refundRequestedAt?.toISOString() ?? null, refundId: order.refundId };
  return null;
}

// ---------------------------------------------------------------------------------------------------
// Customer
// ---------------------------------------------------------------------------------------------------

/** GET /api/v1/orders - the customer's checkouts with their orders, newest first. */
export async function listCustomerOrders(
  userId: string,
  query: { page: number; pageSize: number; status?: OrderStatus[]; groupStatus?: OrderGroupStatus[] },
): Promise<Paginated<OrderGroupDTO>> {
  const where: Prisma.OrderGroupWhereInput = { customerId: userId };
  if (query.groupStatus && query.groupStatus.length > 0) where.status = { in: query.groupStatus };
  if (query.status && query.status.length > 0) where.orders = { some: { status: { in: query.status } } };
  const [rows, total] = await Promise.all([
    prisma.orderGroup.findMany({
      where,
      include: orderGroupInclude,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.orderGroup.count({ where }),
  ]);
  const now = new Date();
  return paginated(
    rows.map((row) => toOrderGroupDTO(row, now)),
    total,
    query,
  );
}

/** GET /api/v1/orders/groups/:id */
export interface OrderGroupDetailDTO extends OrderGroupDTO {
  latestPayment: OrderPaymentDTO | null;
  invoiceId: string | null;
}

export async function getCustomerOrderGroup(userId: string, groupId: string): Promise<OrderGroupDetailDTO> {
  const group = await prisma.orderGroup.findFirst({ where: { id: groupId, customerId: userId }, include: orderGroupInclude });
  if (!group) throw notFound('Order not found.');
  const [latestPayment, invoiceId] = await Promise.all([paymentOf(group.id, group.paymentId), invoiceIdOf(group.id)]);
  return { ...toOrderGroupDTO(group), latestPayment, invoiceId };
}

/** Customer actions on an order. */
export interface CustomerOrderActionsDTO {
  canPay: boolean;
  payRoute: string | null;
  canCancel: boolean;
  /** CHECKOUT = cancelling cancels the whole unpaid checkout; ORDER = only this (paid) order, refunded. */
  cancelScope: 'CHECKOUT' | 'ORDER' | null;
  canConfirmReceived: boolean;
  canReviewSupplier: boolean;
  reviewSupplierRoute: string | null;
  canOpenDispute: boolean;
  disputeRoute: string | null;
}

/** GET /api/v1/orders/:id */
export interface CustomerOrderDetailDTO extends OrderSummaryDTO {
  group: { id: string; ref: string; status: string; total: number; orderCount: number; paidAt: string | null; expiresAt: string | null };
  deliveryAddress: AddressSnapshotDTO;
  notes: string | null;
  items: Array<OrderItemDTO & { canReview: boolean; reviewId: string | null; reviewRoute: string | null }>;
  timeline: TimelineEventDTO[];
  payment: OrderPaymentDTO | null;
  invoiceId: string | null;
  confirmedAt: string | null;
  cancelledReason: string | null;
  supplierNote: string | null;
  refund: OrderRefundDTO | null;
  /** DELIVERED orders complete automatically at this time unless the customer reports a problem. */
  autoCompleteAt: string | null;
  actions: CustomerOrderActionsDTO;
}

async function loadCustomerOrder(userId: string, orderId: string): Promise<OrderDetailRow> {
  const order = await prisma.order.findFirst({ where: { id: orderId, customerId: userId }, include: orderDetailInclude });
  if (!order) throw notFound('Order not found.');
  return order;
}

export async function getCustomerOrder(userId: string, orderId: string): Promise<CustomerOrderDetailDTO> {
  const order = await loadCustomerOrder(userId, orderId);
  const now = new Date();
  const [payment, invoiceId, reviews, refund, orderCount, days] = await Promise.all([
    paymentOf(order.groupId, order.group.paymentId),
    invoiceIdOf(order.groupId),
    prisma.review.findMany({ where: { authorUserId: userId, orderId: order.id }, select: { id: true, productId: true, targetType: true } }),
    refundOf(order),
    prisma.order.count({ where: { groupId: order.groupId } }),
    autoCompleteDays(),
  ]);
  const reviewable = order.status === 'DELIVERED' || order.status === 'COMPLETED';
  const productReview = (productId: string) => reviews.find((review) => review.targetType === 'PRODUCT' && review.productId === productId) ?? null;

  const canPay = order.status === 'AWAITING_PAYMENT' && order.group.status === 'AWAITING_PAYMENT' && (order.group.expiresAt === null || order.group.expiresAt > now);
  const canCancel = order.status === 'AWAITING_PAYMENT' ? order.group.status === 'AWAITING_PAYMENT' : order.status === 'PAID';
  const everPaid = order.paidAt !== null;
  return {
    ...toOrderSummaryDTO(order),
    group: {
      id: order.group.id,
      ref: order.group.ref,
      status: order.group.status,
      total: order.group.total,
      orderCount,
      paidAt: order.group.paidAt?.toISOString() ?? null,
      expiresAt: order.group.expiresAt?.toISOString() ?? null,
    },
    deliveryAddress: readAddressSnapshot(order.group.addressSnapshot, order.group.cityId),
    notes: order.group.notes,
    items: order.items.map((item) => {
      const review = productReview(item.productId);
      return {
        ...toOrderItemDTO(item),
        canReview: reviewable && review === null,
        reviewId: review?.id ?? null,
        reviewRoute: reviewable && review === null ? `/review/new?orderId=${order.id}&productId=${item.productId}` : null,
      };
    }),
    timeline: toTimeline(order.statusEvents, { customerId: order.customerId, supplierUserId: order.supplier.userId }),
    payment,
    invoiceId,
    confirmedAt: order.confirmedAt?.toISOString() ?? null,
    cancelledReason: order.cancelledReason,
    supplierNote: order.supplierNote,
    refund,
    autoCompleteAt: order.status === 'DELIVERED' && order.deliveredAt ? plusDays(order.deliveredAt, days).toISOString() : null,
    actions: {
      canPay,
      payRoute: canPay ? `/pay?purpose=ORDER&referenceId=${order.groupId}` : null,
      canCancel,
      cancelScope: canCancel ? (order.status === 'AWAITING_PAYMENT' ? 'CHECKOUT' : 'ORDER') : null,
      canConfirmReceived: order.status === 'DELIVERED' || order.status === 'OUT_FOR_DELIVERY',
      canReviewSupplier: false,
      reviewSupplierRoute: null, // SINGLE-VENDOR: store reviews stopped
      canOpenDispute: everPaid,
      disputeRoute: everPaid ? `/support/new?orderId=${order.id}` : null,
    },
  };
}

/** Moves a paid order to REFUND_PENDING (cancelled + stock released) inside `tx`. */
async function cancelPaidOrderTx(
  tx: Tx,
  order: { id: string; status: OrderStatus; total: number; items: ReadonlyArray<{ productId: string }> },
  actorUserId: string,
  reason: string,
  by: 'CUSTOMER' | 'SUPPLIER',
): Promise<void> {
  const now = new Date();
  const moved = await tx.order.updateMany({
    where: { id: order.id, status: order.status },
    data: { status: 'REFUND_PENDING', cancelledAt: now, cancelledReason: reason, refundRequestedAt: now },
  });
  if (moved.count === 0) throw conflict('This order was updated in the meantime. Please refresh and try again.');
  await tx.orderStatusEvent.createMany({
    data: [
      { orderId: order.id, fromStatus: order.status, toStatus: 'CANCELLED', actorUserId, note: `Cancelled by the ${by === 'CUSTOMER' ? 'customer' : 'supplier'}: ${reason}` },
      { orderId: order.id, fromStatus: 'CANCELLED', toStatus: 'REFUND_PENDING', actorUserId, note: `Full refund of ${formatPKR(order.total)} requested` },
    ],
  });
  await releaseOrderStock(tx, order.id, actorUserId, 'Order cancelled');
  for (const productId of new Set(order.items.map((item) => item.productId))) {
    await tx.product.updateMany({ where: { id: productId, soldCount: { gt: 0 } }, data: { soldCount: { decrement: 1 } } });
  }
  await audit({ actorUserId, action: 'orders.cancel', entityType: 'Order', entityId: order.id, before: { status: order.status }, after: { status: 'REFUND_PENDING', by, reason } }, tx);
}

async function requestRefundAfterCancel(order: { id: string; ref: string; total: number; group: { paymentId: string | null; ref: string } }, actorUserId: string, reason: string): Promise<void> {
  if (!order.group.paymentId) {
    logger.error({ orderId: order.id }, 'Paid order has no payment id on its group; the refund must be handled manually');
    return;
  }
  await requestOrderRefund({ paymentId: order.group.paymentId, amount: order.total, reason, requestedByUserId: actorUserId, orderIds: [order.id], ref: order.ref });
}

/** POST /api/v1/orders/:id/cancel */
export async function cancelCustomerOrder(userId: string, orderId: string, reason: string): Promise<CustomerOrderDetailDTO> {
  const order = await loadCustomerOrder(userId, orderId);
  if (order.status === 'AWAITING_PAYMENT') {
    if (order.group.status !== 'AWAITING_PAYMENT') throw conflict('This checkout can no longer be cancelled.');
    const inProgress = await prisma.payment.count({ where: { purpose: 'ORDER', referenceId: order.groupId, status: { in: ['PENDING', 'PROCESSING'] } } });
    if (inProgress > 0) {
      throw new AppError('PAYMENT_IN_PROGRESS', 'A payment for this order is being processed. Please wait for it to finish before cancelling.', { statusCode: 409 });
    }
    await prisma.$transaction(async (tx) => {
      const now = new Date();
      const moved = await tx.orderGroup.updateMany({ where: { id: order.groupId, status: 'AWAITING_PAYMENT' }, data: { status: 'CANCELLED' } });
      if (moved.count === 0) throw conflict('This order was updated in the meantime. Please refresh and try again.');
      const orders = await tx.order.findMany({ where: { groupId: order.groupId, status: 'AWAITING_PAYMENT' }, select: { id: true } });
      await tx.order.updateMany({ where: { id: { in: orders.map((o) => o.id) } }, data: { status: 'CANCELLED', cancelledAt: now, cancelledReason: reason } });
      await tx.orderStatusEvent.createMany({
        data: orders.map((o) => ({ orderId: o.id, fromStatus: 'AWAITING_PAYMENT' as const, toStatus: 'CANCELLED' as const, actorUserId: userId, note: `Cancelled by the customer before payment: ${reason}` })),
      });
      for (const o of orders) await releaseOrderStock(tx, o.id, userId, 'Unpaid order cancelled');
      await audit({ actorUserId: userId, action: 'orders.checkout.cancel', entityType: 'OrderGroup', entityId: order.groupId, after: { reason, orderIds: orders.map((o) => o.id) } }, tx);
    });
    return getCustomerOrder(userId, orderId);
  }
  if (order.status !== 'PAID') {
    throw new AppError(
      'ORDER_NOT_CANCELLABLE',
      order.status === 'CANCELLED' || order.status === 'REFUND_PENDING' || order.status === 'REFUNDED'
        ? 'This order is already cancelled.'
        : 'Poday Wala has already confirmed this order, so it can no longer be cancelled here. Contact support if there is a problem.',
      { statusCode: 409 },
    );
  }
  await prisma.$transaction((tx) => cancelPaidOrderTx(tx, order, userId, reason, 'CUSTOMER'));
  await requestRefundAfterCancel(order, userId, `Cancelled by the customer: ${reason}`);
  await notifySupplier(
    { id: order.id, ref: order.ref, supplierUserId: order.supplier.userId },
    'ORDER_CANCELLED_BY_CUSTOMER',
    'Order cancelled by the customer',
    `The customer cancelled order ${order.ref} before it was confirmed. Reason: ${reason}. Do not dispatch it.`,
  );
  return getCustomerOrder(userId, orderId);
}

/** Completes a delivered order inside `tx` (customer confirmation or auto-completion). Returns false when the order was not in `fromStatus`. */
export async function completeOrderTx(tx: Tx, order: { id: string; status: OrderStatus; deliveredAt: Date | null }, actorUserId: string | null, note: string): Promise<boolean> {
  const now = new Date();
  const moved = await tx.order.updateMany({
    where: { id: order.id, status: order.status },
    data: { status: 'COMPLETED', completedAt: now, deliveredAt: order.deliveredAt ?? now },
  });
  if (moved.count === 0) return false;
  const events: Prisma.OrderStatusEventCreateManyInput[] = [];
  if (order.status === 'OUT_FOR_DELIVERY') events.push({ orderId: order.id, fromStatus: 'OUT_FOR_DELIVERY', toStatus: 'DELIVERED', actorUserId, note: 'Received by the customer' });
  events.push({ orderId: order.id, fromStatus: 'DELIVERED', toStatus: 'COMPLETED', actorUserId, note });
  await tx.orderStatusEvent.createMany({ data: events });
  await tx.commissionRecord.updateMany({ where: { orderId: order.id, status: 'PENDING' }, data: { status: 'EARNED', earnedAt: now } });
  return true;
}

/** POST /api/v1/orders/:id/confirm-received */
export async function confirmReceived(userId: string, orderId: string): Promise<CustomerOrderDetailDTO> {
  const order = await loadCustomerOrder(userId, orderId);
  if (order.status === 'COMPLETED') return getCustomerOrder(userId, orderId);
  if (order.status !== 'DELIVERED' && order.status !== 'OUT_FOR_DELIVERY') {
    throw new AppError('ORDER_NOT_DELIVERED', `You can confirm once your order is out for delivery or delivered (it is ${STATUS_WORD[order.status]}).`, { statusCode: 409 });
  }
  await prisma.$transaction(async (tx) => {
    const done = await completeOrderTx(tx, order, userId, 'Customer confirmed the delivery');
    if (!done) throw conflict('This order was updated in the meantime. Please refresh and try again.');
  });
  await notifySupplier(
    { id: order.id, ref: order.ref, supplierUserId: order.supplier.userId },
    'ORDER_COMPLETED',
    'Delivery confirmed',
    `The customer confirmed receiving order ${order.ref}.`,
  );
  return getCustomerOrder(userId, orderId);
}

// ---------------------------------------------------------------------------------------------------
// Supplier
// ---------------------------------------------------------------------------------------------------

/** Supplier order in lists. */
export interface SupplierOrderSummaryDTO {
  id: string;
  ref: string;
  status: OrderStatus;
  customerName: string;
  cityName: string;
  areaName: string | null;
  itemCount: number;
  items: OrderItemDTO[];
  subtotal: number;
  deliveryFee: number;
  /** Items + delivery (what your earnings are based on). */
  gross: number;
  net: number;
  estimatedDeliveryDate: string | null;
  paidAt: string | null;
  createdAt: string;
  nextStatuses: OrderStatus[];
  route: string;
}

/** Supplier order detail. */
export interface SupplierOrderDetailDTO extends SupplierOrderSummaryDTO {
  customer: { name: string; phone: string };
  deliveryAddress: AddressSnapshotDTO;
  /** Customer's delivery instructions. */
  customerNotes: string | null;
  discount: number;
  /** What the customer paid for this order (a platform-funded discount does not reduce your earnings). */
  total: number;
  earnings: OrderEarningsDTO;
  supplierNote: string | null;
  cancelledReason: string | null;
  confirmedAt: string | null;
  deliveredAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  autoCompleteAt: string | null;
  refund: OrderRefundDTO | null;
  timeline: TimelineEventDTO[];
}

const supplierOrderInclude = {
  items: orderItemsInclude,
  group: { select: { addressSnapshot: true, cityId: true, notes: true, paymentId: true, ref: true } },
  customer: { select: { name: true } },
  commissionRecords: { select: { status: true }, orderBy: { createdAt: 'desc' }, take: 1 },
} satisfies Prisma.OrderInclude;

type SupplierOrderRow = Prisma.OrderGetPayload<{ include: typeof supplierOrderInclude }>;

function toSupplierOrderSummary(order: SupplierOrderRow): SupplierOrderSummaryDTO {
  const address = readAddressSnapshot(order.group.addressSnapshot, order.group.cityId);
  const earnings = earningsOf(order, (order.commissionRecords[0]?.status as CommissionStatus | undefined) ?? null);
  return {
    id: order.id,
    ref: order.ref,
    status: order.status,
    customerName: address.contactName || order.customer.name || 'Customer',
    cityName: address.cityName,
    areaName: address.areaName,
    itemCount: order.items.length,
    items: order.items.map(toOrderItemDTO),
    subtotal: order.subtotal,
    deliveryFee: order.deliveryFee,
    gross: earnings.gross,
    net: earnings.net,
    estimatedDeliveryDate: order.estimatedDeliveryDate?.toISOString() ?? null,
    paidAt: order.paidAt?.toISOString() ?? null,
    createdAt: order.createdAt.toISOString(),
    nextStatuses: [...(FULFILMENT_TRANSITIONS[order.status] ?? [])],
    route: `/admin/orders/${order.id}`,
  };
}

/** GET /api/v1/supplier/orders - paid orders of the supplier (+ counts per bucket). */
export async function listSupplierOrders(
  supplier: SupplierProfile,
  query: { page: number; pageSize: number; status?: OrderStatus[]; q?: string },
): Promise<Paginated<SupplierOrderSummaryDTO> & { counts: { new: number; inProgress: number; delivered: number; completed: number; cancelled: number } }> {
  const base: Prisma.OrderWhereInput = { supplierId: supplier.id, paidAt: { not: null } };
  const where: Prisma.OrderWhereInput = { ...base };
  if (query.status && query.status.length > 0) where.status = { in: query.status };
  if (query.q) where.ref = { contains: query.q.toUpperCase() };
  const [rows, total, grouped] = await Promise.all([
    prisma.order.findMany({
      where,
      include: supplierOrderInclude,
      orderBy: [{ paidAt: 'desc' }, { id: 'desc' }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
    }),
    prisma.order.count({ where }),
    prisma.order.groupBy({ by: ['status'], where: base, _count: { _all: true } }),
  ]);
  const count = (...statuses: OrderStatus[]) => grouped.filter((row) => statuses.includes(row.status)).reduce((sum, row) => sum + row._count._all, 0);
  return {
    ...paginated(rows.map(toSupplierOrderSummary), total, query),
    counts: {
      new: count('PAID'),
      inProgress: count('CONFIRMED', 'PROCESSING', 'OUT_FOR_DELIVERY'),
      delivered: count('DELIVERED'),
      completed: count('COMPLETED'),
      cancelled: count('CANCELLED', 'REFUND_PENDING', 'REFUNDED'),
    },
  };
}

async function loadSupplierOrder(supplierId: string, orderId: string): Promise<SupplierOrderRow & { statusEvents: Array<{ id: string; fromStatus: OrderStatus | null; toStatus: OrderStatus; note: string | null; actorUserId: string | null; createdAt: Date }> }> {
  const order = await prisma.order.findFirst({
    where: { id: orderId, supplierId, paidAt: { not: null } },
    include: { ...supplierOrderInclude, statusEvents: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
  });
  if (!order) throw notFound('Order not found.');
  return order;
}

/** GET /api/v1/supplier/orders/:id */
export async function getSupplierOrder(supplier: SupplierProfile, orderId: string): Promise<SupplierOrderDetailDTO> {
  const order = await loadSupplierOrder(supplier.id, orderId);
  const address = readAddressSnapshot(order.group.addressSnapshot, order.group.cityId);
  const [refund, days] = await Promise.all([refundOf(order), autoCompleteDays()]);
  return {
    ...toSupplierOrderSummary(order),
    customer: { name: address.contactName || order.customer.name || 'Customer', phone: address.contactPhone },
    deliveryAddress: address,
    customerNotes: order.group.notes,
    discount: order.discount,
    total: order.total,
    earnings: earningsOf(order, (order.commissionRecords[0]?.status as CommissionStatus | undefined) ?? null),
    supplierNote: order.supplierNote,
    cancelledReason: order.cancelledReason,
    confirmedAt: order.confirmedAt?.toISOString() ?? null,
    deliveredAt: order.deliveredAt?.toISOString() ?? null,
    completedAt: order.completedAt?.toISOString() ?? null,
    cancelledAt: order.cancelledAt?.toISOString() ?? null,
    autoCompleteAt: order.status === 'DELIVERED' && order.deliveredAt ? plusDays(order.deliveredAt, days).toISOString() : null,
    refund,
    timeline: toTimeline(order.statusEvents, { customerId: order.customerId, supplierUserId: supplier.userId }),
  };
}

/** POST /api/v1/supplier/orders/:id/status */
export async function updateSupplierOrderStatus(supplier: SupplierProfile, userId: string, orderId: string, input: SupplierOrderStatusInput): Promise<SupplierOrderDetailDTO> {
  const order = await loadSupplierOrder(supplier.id, orderId);
  const target = input.status;
  if (order.status === target) return getSupplierOrder(supplier, orderId);
  const allowed = FULFILMENT_TRANSITIONS[order.status] ?? [];
  if (!allowed.includes(target)) {
    throw new AppError('INVALID_TRANSITION', `An order that is ${STATUS_WORD[order.status]} can't be marked ${STATUS_WORD[target]}.`, {
      statusCode: 409,
      details: { from: order.status, to: target, allowed },
    });
  }
  const customer = { id: order.id, ref: order.ref, customerId: order.customerId, supplierName: 'Poday Wala', total: order.total };

  if (target === 'CANCELLED') {
    const reason = input.note ?? '';
    await prisma.$transaction((tx) => cancelPaidOrderTx(tx, order, userId, reason, 'SUPPLIER'));
    await requestRefundAfterCancel({ ...order, group: { paymentId: order.group.paymentId, ref: order.group.ref } }, userId, `Cancelled by Poday Wala: ${reason}`);
    await notifyCustomerCancelled(customer, reason, true);
    return getSupplierOrder(supplier, orderId);
  }

  let estimatedDeliveryDate: Date | undefined;
  if (input.estimatedDeliveryDate && target !== 'DELIVERED') {
    estimatedDeliveryDate = karachiStartOfDateKey(input.estimatedDeliveryDate);
    if (estimatedDeliveryDate.getTime() < karachiDayStart(new Date()).getTime()) {
      throw badRequest('The delivery date cannot be in the past.', { fields: { estimatedDeliveryDate: 'Choose today or a later date.' } });
    }
  }
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    const moved = await tx.order.updateMany({
      where: { id: order.id, supplierId: supplier.id, status: order.status },
      data: {
        status: target,
        ...(target === 'CONFIRMED' ? { confirmedAt: now } : {}),
        ...(target === 'DELIVERED' ? { deliveredAt: now } : {}),
        ...(estimatedDeliveryDate ? { estimatedDeliveryDate } : {}),
        ...(input.note ? { supplierNote: input.note } : {}),
      },
    });
    if (moved.count === 0) throw conflict('This order was updated in the meantime. Please refresh and try again.');
    await tx.orderStatusEvent.create({ data: { orderId: order.id, fromStatus: order.status, toStatus: target, actorUserId: userId, note: input.note ?? null } });
  });
  await notifyCustomerStatus(customer, target);
  return getSupplierOrder(supplier, orderId);
}

// ---------------------------------------------------------------------------------------------------
// Poday Wala staff (house store) wrappers - used by /api/v1/admin/orders
// ---------------------------------------------------------------------------------------------------

async function houseStore(): Promise<SupplierProfile> {
  const house = await getHouse();
  return prisma.supplierProfile.findUniqueOrThrow({ where: { id: house.storeId } });
}

/** Paid orders of the house store (+ counts per bucket). */
export async function listHouseOrders(query: { page: number; pageSize: number; status?: OrderStatus[]; q?: string }) {
  return listSupplierOrders(await houseStore(), query);
}

/** One paid house order. */
export async function getHouseOrder(orderId: string): Promise<SupplierOrderDetailDTO> {
  return getSupplierOrder(await houseStore(), orderId);
}

/**
 * Staff fulfilment step (CONFIRMED | PROCESSING | OUT_FOR_DELIVERY | DELIVERED, or CANCELLED with a refund);
 * an illegal step → 409 INVALID_TRANSITION. The staff member is recorded as the actor of the status event.
 */
export async function updateHouseOrderStatus(staffUserId: string, orderId: string, input: SupplierOrderStatusInput): Promise<SupplierOrderDetailDTO> {
  return updateSupplierOrderStatus(await houseStore(), staffUserId, orderId, input);
}
