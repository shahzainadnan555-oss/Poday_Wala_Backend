import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { orderPaymentHandler } from '../../src/modules/orders/payment-handler';
import { getPaymentPurposeHandler, resolvePayable } from '../../src/modules/payments/registry';
import { authHeaders, buildTestApp, createProduct, createSupplier, createUser, getCategory, resetDb } from '../helpers';
import { addToCart, checkout, completeRequestedRefund, createAddress, createOrderPayment, eventually, failPayment, ledgerFor, partyBalance, payGroup, refundPayment, succeedPayment } from './helpers';

describe('ORDER payment handler', () => {
  let app: FastifyInstance;
  let customer: User;

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
    customer = await createUser({ phoneVerified: true });
  });

  /** Two suppliers in one checkout: A sells 2 × 10,000 (+500 delivery), B sells 1 × 4,000 pavers (+300 delivery). */
  async function twoSupplierCheckout() {
    const a = await createSupplier({ deliveryAreas: [{ citySlug: 'islamabad', deliveryFee: 500 }] });
    const b = await createSupplier({ deliveryAreas: [{ citySlug: 'islamabad', deliveryFee: 300 }] });
    const productA = await createProduct({ supplierId: a.supplier.id, price: 10_000, stockQuantity: 10 });
    const productB = await createProduct({ supplierId: b.supplier.id, price: 4000, stockQuantity: 10, categorySlug: 'pavers-hard-landscaping', subcategorySlug: null });
    await addToCart(app, customer, productA.id, 2);
    await addToCart(app, customer, productB.id, 1);
    const address = await createAddress(customer.id);
    const result = await checkout(app, customer, address.id);
    return { a, b, productA, productB, result, groupId: result.orderGroup.id };
  }

  it('is registered for ORDER and resolves the payable amount for the owner only', async () => {
    expect(getPaymentPurposeHandler('ORDER')).toBe(orderPaymentHandler);
    const { groupId, result } = await twoSupplierCheckout();
    await expect(resolvePayable('ORDER', { referenceId: groupId, userId: customer.id })).resolves.toEqual({
      amount: 24_800,
      description: `Poday Wala order ${result.orderGroup.ref}: 2 items`,
      currency: 'PKR',
    });
    const stranger = await createUser();
    await expect(resolvePayable('ORDER', { referenceId: groupId, userId: stranger.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(resolvePayable('ORDER', { referenceId: 'not-a-uuid', userId: customer.id })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await prisma.orderGroup.update({ where: { id: groupId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expect(resolvePayable('ORDER', { referenceId: groupId, userId: customer.id })).rejects.toMatchObject({ code: 'CHECKOUT_EXPIRED', statusCode: 409 });
  });

  it('onSucceeded marks everything PAID, books it all as sales revenue in a balanced ledger (idempotent) and tells ORDERS staff', async () => {
    const staff = await createUser({ roles: ['ADMIN'], adminPermissions: ['ORDERS'] });
    const { a, b, groupId } = await twoSupplierCheckout();
    const payment = await payGroup(groupId, customer.id, 24_800);

    const group = await prisma.orderGroup.findUniqueOrThrow({ where: { id: groupId }, include: { orders: { include: { statusEvents: true } } } });
    expect(group).toMatchObject({ status: 'PAID', paymentId: payment.id });
    expect(group.paidAt).not.toBeNull();
    for (const order of group.orders) {
      expect(order.status).toBe('PAID');
      expect(order.paidAt).not.toBeNull();
      expect(order.statusEvents.map((event) => event.toStatus)).toEqual(['AWAITING_PAYMENT', 'PAID']);
    }
    const records = await prisma.commissionRecord.findMany({ where: { paymentId: payment.id } });
    const recordA = records.find((record) => record.partyUserId === a.user.id);
    const recordB = records.find((record) => record.partyUserId === b.user.id);
    expect(recordA).toMatchObject({ kind: 'PRODUCT', status: 'PENDING', grossAmount: 20_500, rateBps: 10_000, commissionAmount: 20_500, netAmount: 0 });
    expect(recordB).toMatchObject({ grossAmount: 4300, rateBps: 10_000, commissionAmount: 4300, netAmount: 0 });

    const { transactions, sum } = await ledgerFor(payment.id);
    expect(transactions).toHaveLength(1);
    expect(transactions[0]?.type).toBe('PAYMENT_CAPTURE');
    expect(sum('GATEWAY_CLEARING', 'debit')).toBe(24_800);
    expect(sum('SUPPLIER_PAYABLE', 'credit')).toBe(0);
    expect(sum('PLATFORM_COMMISSION_REVENUE', 'credit')).toBe(24_800);
    expect(transactions[0]?.entries.some((entry) => entry.account === 'SUPPLIER_PAYABLE')).toBe(false);

    // Idempotent: replaying the callback changes nothing.
    await prisma.$transaction((tx) => orderPaymentHandler.onSucceeded(tx, payment));
    expect(await prisma.commissionRecord.count({ where: { paymentId: payment.id } })).toBe(2);
    expect(await prisma.ledgerTransaction.count({ where: { paymentId: payment.id } })).toBe(1);

    await eventually(async () => (await prisma.notification.count({ where: { type: 'NEW_ORDER', userId: staff.id } })) === 2);
    expect(await prisma.notification.count({ where: { type: 'NEW_ORDER', userId: { in: [a.user.id, b.user.id] } } })).toBe(0);
    const newOrder = await prisma.notification.findFirstOrThrow({ where: { userId: staff.id, type: 'NEW_ORDER' } });
    expect(newOrder).toMatchObject({ category: 'ORDERS' });
    expect((newOrder.data as { route: string }).route).toMatch(/^\/admin\/orders\//);
    await expect(resolvePayable('ORDER', { referenceId: groupId, userId: customer.id })).rejects.toMatchObject({ code: 'ALREADY_PAID' });
  });

  it('ignores commission rules: every order is snapshotted at the fixed house rate (all sales revenue)', async () => {
    const pavers = await getCategory('pavers-hard-landscaping');
    await prisma.commissionRule.create({ data: { name: 'Old category rule', scope: 'CATEGORY', categoryId: pavers.id, rateBps: 500 } });
    const supplierY = await createSupplier({ deliveryAreas: [{ citySlug: 'islamabad', deliveryFee: 1000 }] });
    const paverY = await createProduct({ supplierId: supplierY.supplier.id, price: 10_000, categorySlug: 'pavers-hard-landscaping', subcategorySlug: null });
    await addToCart(app, customer, paverY.id, 1);
    const { orderGroup } = await checkout(app, customer, (await createAddress(customer.id)).id);
    const orderY = await prisma.order.findFirstOrThrow({ where: { groupId: orderGroup.id }, include: { items: true } });
    expect(orderY).toMatchObject({ commissionRateBps: 10_000, commissionAmount: 11_000 });
    expect(orderY.items[0]?.commissionRateBps).toBe(10_000);
    const payment = await payGroup(orderGroup.id, customer.id, orderGroup.total);
    const { sum } = await ledgerFor(payment.id);
    expect(sum('PLATFORM_COMMISSION_REVENUE', 'credit')).toBe(11_000);
    expect(sum('SUPPLIER_PAYABLE', 'credit')).toBe(0);
  });

  it('onFailed releases the stock but keeps the checkout payable; resolvePayable reserves it again', async () => {
    const { productA, productB, groupId } = await twoSupplierCheckout();
    expect((await prisma.product.findUniqueOrThrow({ where: { id: productA.id } })).stockQuantity).toBe(8);
    const attempt = await createOrderPayment(groupId, customer.id, 24_800);
    await failPayment(attempt);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: productA.id } })).stockQuantity).toBe(10);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: productB.id } })).stockQuantity).toBe(10);
    expect((await prisma.orderGroup.findUniqueOrThrow({ where: { id: groupId } })).status).toBe('AWAITING_PAYMENT');

    await expect(resolvePayable('ORDER', { referenceId: groupId, userId: customer.id })).resolves.toMatchObject({ amount: 24_800 });
    expect((await prisma.product.findUniqueOrThrow({ where: { id: productA.id } })).stockQuantity).toBe(8);

    // A retry with another method succeeds.
    const retry = await payGroup(groupId, customer.id, 24_800, 'CARD');
    expect((await prisma.orderGroup.findUniqueOrThrow({ where: { id: groupId } })).paymentId).toBe(retry.id);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: productA.id } })).stockQuantity).toBe(8);
  });

  it('cancels the checkout when released stock was sold to someone else before the retry', async () => {
    const { productA, groupId } = await twoSupplierCheckout();
    await failPayment(await createOrderPayment(groupId, customer.id, 24_800));
    await prisma.product.update({ where: { id: productA.id }, data: { stockQuantity: 1 } });
    await expect(resolvePayable('ORDER', { referenceId: groupId, userId: customer.id })).rejects.toMatchObject({ code: 'OUT_OF_STOCK' });
    expect((await prisma.orderGroup.findUniqueOrThrow({ where: { id: groupId } })).status).toBe('CANCELLED');
    expect((await prisma.product.findUniqueOrThrow({ where: { id: productA.id } })).stockQuantity).toBe(1);
  });

  it('accepts a late payment for an expired checkout when stock is still available, otherwise books it for refund', async () => {
    const { groupId, productA } = await twoSupplierCheckout();
    const late = await createOrderPayment(groupId, customer.id, 24_800);
    await prisma.orderGroup.update({ where: { id: groupId }, data: { status: 'EXPIRED' } });
    await prisma.order.updateMany({ where: { groupId }, data: { status: 'CANCELLED' } });
    for (const order of await prisma.order.findMany({ where: { groupId } })) {
      await prisma.$transaction(async (tx) => {
        await tx.order.update({ where: { id: order.id }, data: { stockReleasedAt: new Date() } });
        const { releaseReservedStock } = await import('../../src/modules/suppliers/inventory');
        await releaseReservedStock(tx, order.id, null, 'test expiry');
      });
    }
    await succeedPayment(late);
    expect((await prisma.orderGroup.findUniqueOrThrow({ where: { id: groupId } })).status).toBe('PAID');
    expect((await prisma.product.findUniqueOrThrow({ where: { id: productA.id } })).stockQuantity).toBe(8);

    // Sold out case
    const second = await twoSupplierCheckout();
    const latePayment = await createOrderPayment(second.groupId, customer.id, 24_800);
    await prisma.orderGroup.update({ where: { id: second.groupId }, data: { status: 'EXPIRED' } });
    for (const order of await prisma.order.findMany({ where: { groupId: second.groupId } })) {
      await prisma.$transaction(async (tx) => {
        await tx.order.update({ where: { id: order.id }, data: { stockReleasedAt: new Date(), status: 'CANCELLED' } });
        const { releaseReservedStock } = await import('../../src/modules/suppliers/inventory');
        await releaseReservedStock(tx, order.id, null, 'test expiry');
      });
    }
    await prisma.product.update({ where: { id: second.productA.id }, data: { stockQuantity: 0 } });
    await succeedPayment(latePayment);
    const orders = await prisma.order.findMany({ where: { groupId: second.groupId } });
    expect(orders.every((order) => order.status === 'REFUND_PENDING')).toBe(true);
    const { sum } = await ledgerFor(latePayment.id);
    expect(sum('GATEWAY_CLEARING', 'debit')).toBe(24_800);
    expect(sum('CUSTOMER_REFUNDS', 'credit')).toBe(24_800);
    expect(await prisma.commissionRecord.count({ where: { paymentId: latePayment.id } })).toBe(0);

    // The full refund is requested after commit; completing it marks the orders REFUNDED without any supplier entries.
    await eventually(async () => (await prisma.refund.count({ where: { paymentId: latePayment.id } })) === 1);
    const refund = await prisma.refund.findFirstOrThrow({ where: { paymentId: latePayment.id } });
    expect(refund).toMatchObject({ amount: 24_800, status: 'REQUESTED' });
    expect((await prisma.order.findMany({ where: { groupId: second.groupId } })).every((order) => order.refundId === refund.id)).toBe(true);
    await completeRequestedRefund(refund.id);
    expect((await prisma.order.findMany({ where: { groupId: second.groupId } })).every((order) => order.status === 'REFUNDED')).toBe(true);
    expect((await prisma.orderGroup.findUniqueOrThrow({ where: { id: second.groupId } })).status).toBe('REFUNDED');
    const after = await ledgerFor(latePayment.id);
    expect(after.transactions.map((transaction) => transaction.type)).toEqual(['PAYMENT_CAPTURE', 'REFUND']);
    expect(after.sum('CUSTOMER_REFUNDS', 'debit')).toBe(24_800);
  });

  it('books a duplicate payment as owed back to the customer', async () => {
    const { groupId } = await twoSupplierCheckout();
    const first = await createOrderPayment(groupId, customer.id, 24_800);
    const second = await createOrderPayment(groupId, customer.id, 24_800, 'EASYPAISA');
    await succeedPayment(first);
    await succeedPayment(second);
    const group = await prisma.orderGroup.findUniqueOrThrow({ where: { id: groupId } });
    expect(group.paymentId).toBe(first.id);
    const { sum } = await ledgerFor(second.id);
    expect(sum('CUSTOMER_REFUNDS', 'credit')).toBe(24_800);
    expect(await prisma.commissionRecord.count({ where: { paymentId: second.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'orders.payment.duplicate' } })).toBe(1);
  });

  it('onRefunded (through the PAYMENTS refund flow): full refund → REFUNDED, commissions reversed, stock released', async () => {
    const { a, b, productA, groupId } = await twoSupplierCheckout();
    const payment = await payGroup(groupId, customer.id, 24_800);
    await refundPayment(payment, 24_800);

    const group = await prisma.orderGroup.findUniqueOrThrow({ where: { id: groupId }, include: { orders: true } });
    expect(group.status).toBe('REFUNDED');
    expect(group.orders.every((order) => order.status === 'REFUNDED')).toBe(true);
    const records = await prisma.commissionRecord.findMany({ where: { paymentId: payment.id } });
    expect(records.every((record) => record.status === 'REVERSED' && record.netAmount === 0)).toBe(true);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: productA.id } })).stockQuantity).toBe(10);

    const { sum } = await ledgerFor(payment.id); // every transaction balances
    expect(sum('GATEWAY_CLEARING', 'credit')).toBe(24_800);
    expect(await partyBalance('SUPPLIER_PAYABLE', a.user.id)).toBe(0);
    expect(await partyBalance('SUPPLIER_PAYABLE', b.user.id)).toBe(0);
    expect(await partyBalance('PLATFORM_COMMISSION_REVENUE', null)).toBe(0);
  });

  it('onRefunded: refunding one cancelled order of a multi-supplier checkout reverses exactly that supplier', async () => {
    const { a, b, groupId } = await twoSupplierCheckout();
    const payment = await payGroup(groupId, customer.id, 24_800);
    const orderB = await prisma.order.findFirstOrThrow({ where: { groupId, supplierId: b.supplier.id } });
    const cancelled = await app.inject({ method: 'POST', url: `/api/v1/orders/${orderB.id}/cancel`, headers: await authHeaders(customer), payload: { reason: 'Ordered by mistake' } });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(cancelled.json()).toMatchObject({ status: 'REFUND_PENDING', refund: { status: 'REQUESTED', amount: 4300 } });
    const refundId = (await prisma.order.findUniqueOrThrow({ where: { id: orderB.id } })).refundId;
    expect(refundId).not.toBeNull();
    expect(await prisma.refund.findUniqueOrThrow({ where: { id: refundId as string } })).toMatchObject({ amount: 4300, status: 'REQUESTED', paymentId: payment.id });

    await completeRequestedRefund(refundId as string);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderB.id } })).status).toBe('REFUNDED');
    expect((await prisma.orderGroup.findUniqueOrThrow({ where: { id: groupId } })).status).toBe('PARTIALLY_REFUNDED');
    const recordB = await prisma.commissionRecord.findFirstOrThrow({ where: { orderId: orderB.id } });
    expect(recordB).toMatchObject({ status: 'REVERSED', netAmount: 0 });
    const recordA = await prisma.commissionRecord.findFirstOrThrow({ where: { paymentId: payment.id, orderId: { not: orderB.id } } });
    expect(recordA).toMatchObject({ status: 'PENDING', grossAmount: 20_500, commissionAmount: 20_500, netAmount: 0 });

    await ledgerFor(payment.id); // every transaction balances
    expect(await partyBalance('SUPPLIER_PAYABLE', a.user.id)).toBe(0);
    expect(await partyBalance('SUPPLIER_PAYABLE', b.user.id)).toBe(0);
    expect(await partyBalance('PLATFORM_COMMISSION_REVENUE', null)).toBe(20_500);

    // Refunding the rest later reverses supplier A exactly as well.
    await refundPayment(payment, 20_500);
    expect((await prisma.orderGroup.findUniqueOrThrow({ where: { id: groupId } })).status).toBe('REFUNDED');
    expect(await partyBalance('SUPPLIER_PAYABLE', a.user.id)).toBe(0);
    expect(await partyBalance('PLATFORM_COMMISSION_REVENUE', null)).toBe(0);
  });

  it('handles a discount applied at payment time (it reduces Poday Wala sales revenue)', async () => {
    const { groupId } = await twoSupplierCheckout();
    const payment = await payGroup(groupId, customer.id, 24_000); // 800 less than the order total
    const group = await prisma.orderGroup.findUniqueOrThrow({ where: { id: groupId }, include: { orders: true } });
    expect(group).toMatchObject({ total: 24_000, discountTotal: 800 });
    expect(group.orders.reduce((sum, order) => sum + order.total, 0)).toBe(24_000);
    const { sum } = await ledgerFor(payment.id);
    expect(sum('GATEWAY_CLEARING', 'debit')).toBe(24_000);
    expect(sum('SUPPLIER_PAYABLE', 'credit')).toBe(0);
    expect(sum('PLATFORM_COMMISSION_REVENUE', 'credit')).toBe(24_800 - 800);
  });

  it('applies an ORDERS discount code at checkout (platform-funded) and redeems it on payment', async () => {
    const code = await prisma.discountCode.create({
      data: { code: 'GARDEN10', type: 'PERCENT', value: 1000, maxDiscount: 2000, appliesTo: 'ORDERS', perUserLimit: 1 },
    });
    const { groupId, a, b } = await (async () => {
      const sa = await createSupplier({ deliveryAreas: [{ citySlug: 'islamabad', deliveryFee: 500 }] });
      const sb = await createSupplier({ deliveryAreas: [{ citySlug: 'islamabad', deliveryFee: 300 }] });
      const pa = await createProduct({ supplierId: sa.supplier.id, price: 10_000, stockQuantity: 10 });
      const pb = await createProduct({ supplierId: sb.supplier.id, price: 4000, stockQuantity: 10 });
      await addToCart(app, customer, pa.id, 2);
      await addToCart(app, customer, pb.id, 1);
      const address = await createAddress(customer.id);
      const preview = await app.inject({ method: 'POST', url: '/api/v1/orders/checkout/preview', headers: await authHeaders(customer), payload: { addressId: address.id, discountCode: 'garden10' } });
      // 10% of the 24,000 items subtotal = 2,400, capped at 2,000
      expect(preview.json()).toMatchObject({ discount: { code: 'GARDEN10', status: 'APPLIED', amount: 2000 }, totals: { subtotal: 24_000, deliveryTotal: 800, discountTotal: 2000, total: 22_800 } });
      const result = await checkout(app, customer, address.id, { discountCode: 'garden10', expectedTotal: 22_800 });
      return { groupId: result.orderGroup.id, a: sa, b: sb };
    })();
    const group = await prisma.orderGroup.findUniqueOrThrow({ where: { id: groupId }, include: { orders: true } });
    expect(group).toMatchObject({ discountTotal: 2000, total: 22_800, discountCodeId: code.id });
    expect(group.orders.reduce((sum, order) => sum + order.discount, 0)).toBe(2000);

    // The same single-use code cannot be held by a second unpaid checkout.
    const another = await createProduct({ price: 9000 });
    await addToCart(app, customer, another.id, 1);
    const address2 = await createAddress(customer.id);
    const reused = await app.inject({ method: 'POST', url: '/api/v1/orders/checkout', headers: await authHeaders(customer), payload: { addressId: address2.id, discountCode: 'GARDEN10' } });
    expect(reused.statusCode).toBe(409);
    expect(reused.json().error).toMatchObject({ code: 'DISCOUNT_INVALID', message: 'You have already used this code.' });
    const unknown = await app.inject({ method: 'POST', url: '/api/v1/orders/checkout/preview', headers: await authHeaders(customer), payload: { addressId: address2.id, discountCode: 'NOPE99' } });
    expect(unknown.json().discount).toMatchObject({ status: 'INVALID', amount: 0, message: 'This code is not valid.' });

    const payment = await payGroup(groupId, customer.id, 22_800);
    const redemption = await prisma.discountRedemption.findFirstOrThrow({ where: { codeId: code.id } });
    expect(redemption).toMatchObject({ userId: customer.id, amount: 2000, orderGroupId: groupId, paymentId: payment.id });
    expect((await prisma.discountCode.findUniqueOrThrow({ where: { id: code.id } })).usedCount).toBe(1);
    // The discount reduces Poday Wala sales revenue; no payables exist.
    const { sum } = await ledgerFor(payment.id);
    expect(sum('GATEWAY_CLEARING', 'debit')).toBe(22_800);
    expect(await partyBalance('SUPPLIER_PAYABLE', a.user.id)).toBe(0);
    expect(await partyBalance('SUPPLIER_PAYABLE', b.user.id)).toBe(0);
    expect(await partyBalance('PLATFORM_COMMISSION_REVENUE', null)).toBe(24_800 - 2000);
  });
});
