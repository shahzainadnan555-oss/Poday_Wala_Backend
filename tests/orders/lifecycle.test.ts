import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { runJobOnce } from '../../src/lib/jobs';
import { AUTO_COMPLETE_JOB, autoCompleteDeliveredOrders, EXPIRE_UNPAID_JOB, expireUnpaidOrderGroups } from '../../src/modules/orders/jobs';
import { authHeaders, buildTestApp, createHouse, createProduct, createUser, resetDb } from '../helpers';
import { addToCart, checkout, createAddress, createOrderPayment, eventually, payGroup } from './helpers';

/**
 * Order life cycle (single-vendor): Poday Wala staff (ORDERS) fulfil house-store orders through
 * POST /api/v1/admin/orders/:id/status; customers cancel / confirm; jobs expire and auto-complete.
 */
describe('order lifecycle', () => {
  let app: FastifyInstance;
  let customer: User;
  let staff: User;

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
    customer = await createUser({ phoneVerified: true });
    staff = await createUser({ roles: ['ADMIN'], adminPermissions: ['ORDERS'] });
  });

  async function paidOrder(quantity = 2) {
    const house = await createHouse();
    const supplier = { user: staff, supplier: house.store };
    const product = await createProduct({ supplierId: house.storeId, price: 1000, stockQuantity: 10 });
    await addToCart(app, customer, product.id, quantity);
    const address = await createAddress(customer.id);
    const { orderGroup } = await checkout(app, customer, address.id);
    const payment = await payGroup(orderGroup.id, customer.id, orderGroup.total);
    const order = await prisma.order.findFirstOrThrow({ where: { groupId: orderGroup.id } });
    return { supplier, product, order, payment, groupId: orderGroup.id };
  }

  async function supplierStatus(user: User, orderId: string, payload: Record<string, unknown>) {
    return app.inject({ method: 'POST', url: `/api/v1/admin/orders/${orderId}/status`, headers: await authHeaders(user), payload });
  }

  it('staff move orders through the strict transition map and the customer is notified each time', async () => {
    const { order } = await paidOrder();
    const skip = await supplierStatus(staff, order.id, { status: 'OUT_FOR_DELIVERY' });
    expect(skip.statusCode).toBe(409);
    expect(skip.json().error).toMatchObject({ code: 'INVALID_TRANSITION', details: { from: 'PAID', allowed: ['CONFIRMED', 'CANCELLED'] } });

    const tomorrow = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const confirmed = await supplierStatus(staff, order.id, { status: 'CONFIRMED', note: 'Packed tomorrow', estimatedDeliveryDate: tomorrow });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect(confirmed.json()).toMatchObject({ status: 'CONFIRMED', stage: 'TO_DISPATCH', supplierNote: 'Packed tomorrow', actions: { nextStatuses: ['PROCESSING'] } });
    expect(confirmed.json().estimatedDeliveryDate).not.toBeNull();
    expect(await prisma.auditLog.count({ where: { action: 'admin.order.status', entityId: order.id } })).toBe(1);
    for (const status of ['PROCESSING', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
      const response = await supplierStatus(staff, order.id, { status });
      expect(response.statusCode, response.body).toBe(200);
    }
    const delivered = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { statusEvents: { orderBy: { createdAt: 'asc' } } } });
    expect(delivered.status).toBe('DELIVERED');
    expect(delivered.deliveredAt).not.toBeNull();
    expect(delivered.statusEvents.map((event) => event.toStatus)).toEqual(['AWAITING_PAYMENT', 'PAID', 'CONFIRMED', 'PROCESSING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    const cancelLate = await app.inject({ method: 'POST', url: `/api/v1/admin/orders/${order.id}/cancel`, headers: await authHeaders(staff), payload: { reason: 'Too late to cancel' } });
    expect(cancelLate.statusCode).toBe(409);
    const confirmedNotice = await prisma.notification.findFirstOrThrow({ where: { userId: customer.id, type: 'ORDER_CONFIRMED' } });
    expect(confirmedNotice.body).toContain('Poday Wala confirmed your order');
    await eventually(async () => (await prisma.notification.count({ where: { userId: customer.id, type: { startsWith: 'ORDER_' }, category: 'ORDERS' } })) >= 4);
    const types = (await prisma.notification.findMany({ where: { userId: customer.id } })).map((notification) => notification.type);
    expect(types).toEqual(expect.arrayContaining(['ORDER_CONFIRMED', 'ORDER_PROCESSING', 'ORDER_OUT_FOR_DELIVERY', 'ORDER_DELIVERED']));

    const detail = await app.inject({ method: 'GET', url: `/api/v1/orders/${order.id}`, headers: await authHeaders(customer) });
    expect(detail.json()).toMatchObject({ status: 'DELIVERED', actions: { canConfirmReceived: true, canCancel: false, canOpenDispute: true } });
    expect(detail.json().autoCompleteAt).not.toBeNull();
    expect(detail.json().items[0]).toMatchObject({ canReview: true });
    expect(detail.json().timeline.at(-1)).toMatchObject({ status: 'DELIVERED', actor: 'ADMIN' });
    expect(detail.json().actions.reviewSupplierRoute).toBeNull();
  });

  it('only ORDERS staff can fulfil, and only paid house orders (no IDOR)', async () => {
    const { order } = await paidOrder();
    const projectsOnly = await createUser({ roles: ['ADMIN'], adminPermissions: ['PROJECTS'] });
    expect((await supplierStatus(projectsOnly, order.id, { status: 'CONFIRMED' })).statusCode).toBe(403);
    expect((await supplierStatus(customer, order.id, { status: 'CONFIRMED' })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/api/v1/supplier/orders/${order.id}`, headers: await authHeaders(staff) })).statusCode).toBe(404);
    expect((await supplierStatus(staff, order.id, { status: 'SHIPPED' })).statusCode).toBe(400);

    // Unpaid orders cannot be moved.
    const product = await createProduct({ supplierId: (await createHouse()).storeId });
    await addToCart(app, customer, product.id, 1);
    const { orderGroup } = await checkout(app, customer, (await createAddress(customer.id)).id);
    const unpaid = await prisma.order.findFirstOrThrow({ where: { groupId: orderGroup.id } });
    expect((await supplierStatus(staff, unpaid.id, { status: 'CONFIRMED' })).statusCode).toBe(404);

    // Customers cannot read each other's orders.
    const stranger = await createUser();
    expect((await app.inject({ method: 'GET', url: `/api/v1/orders/${order.id}`, headers: await authHeaders(stranger) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/api/v1/orders/${order.id}/cancel`, headers: await authHeaders(stranger), payload: { reason: 'Not mine' } })).statusCode).toBe(404);
  });

  it('staff cancellation needs a reason, releases stock and requests a full refund (REFUND_PENDING)', async () => {
    const { product, order, payment } = await paidOrder(3);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity).toBe(7);
    const headers = await authHeaders(staff);
    expect((await supplierStatus(staff, order.id, { status: 'CANCELLED', note: 'Use cancel' })).statusCode).toBe(400);
    const noReason = await app.inject({ method: 'POST', url: `/api/v1/admin/orders/${order.id}/cancel`, headers, payload: {} });
    expect(noReason.statusCode).toBe(400);
    await supplierStatus(staff, order.id, { status: 'CONFIRMED' });
    const cancelled = await app.inject({ method: 'POST', url: `/api/v1/admin/orders/${order.id}/cancel`, headers, payload: { reason: 'Out of this colour' } });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(cancelled.json()).toMatchObject({ refund: { mode: 'FULL', requested: order.total }, order: { status: 'REFUND_PENDING', cancelledReason: 'Out of this colour' } });
    expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity).toBe(10);
    const refund = await prisma.refund.findFirstOrThrow({ where: { paymentId: payment.id } });
    expect(refund).toMatchObject({ amount: order.total, status: 'REQUESTED' });
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).refundId).toBe(refund.id);
    await eventually(async () => (await prisma.notification.count({ where: { userId: customer.id, type: 'ORDER_CANCELLED_BY_ADMIN' } })) === 1);
    const list = await app.inject({ method: 'GET', url: '/api/v1/admin/orders?stage=ISSUES', headers });
    expect(list.json()).toMatchObject({ total: 1, items: [{ id: order.id, stage: 'ISSUES' }] });
  });

  it('customers cancel unpaid checkouts entirely, paid orders with a refund, and nothing after confirmation', async () => {
    const house = await createHouse();
    const product = await createProduct({ supplierId: house.storeId, price: 1000, stockQuantity: 10 });
    await addToCart(app, customer, product.id, 4);
    const { orderGroup } = await checkout(app, customer, (await createAddress(customer.id)).id);
    const unpaid = await prisma.order.findFirstOrThrow({ where: { groupId: orderGroup.id } });
    const headers = await authHeaders(customer);

    // A payment in progress blocks the cancellation.
    const attempt = await createOrderPayment(orderGroup.id, customer.id, orderGroup.total);
    const blocked = await app.inject({ method: 'POST', url: `/api/v1/orders/${unpaid.id}/cancel`, headers, payload: { reason: 'Changed my mind' } });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('PAYMENT_IN_PROGRESS');
    await prisma.payment.update({ where: { id: attempt.id }, data: { status: 'FAILED' } });

    const cancelled = await app.inject({ method: 'POST', url: `/api/v1/orders/${unpaid.id}/cancel`, headers, payload: { reason: 'Changed my mind' } });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(cancelled.json()).toMatchObject({ status: 'CANCELLED', group: { status: 'CANCELLED' }, actions: { canPay: false } });
    expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity).toBe(10);

    const { order } = await paidOrder();
    await supplierStatus(staff, order.id, { status: 'CONFIRMED' });
    const tooLate = await app.inject({ method: 'POST', url: `/api/v1/orders/${order.id}/cancel`, headers, payload: { reason: 'Too slow' } });
    expect(tooLate.statusCode).toBe(409);
    expect(tooLate.json().error.code).toBe('ORDER_NOT_CANCELLABLE');
  });

  it('confirm-received completes the order (revenue record EARNED) and tells staff', async () => {
    const { order, payment } = await paidOrder();
    const early = await app.inject({ method: 'POST', url: `/api/v1/orders/${order.id}/confirm-received`, headers: await authHeaders(customer) });
    expect(early.statusCode).toBe(409);
    for (const status of ['CONFIRMED', 'PROCESSING', 'OUT_FOR_DELIVERY', 'DELIVERED']) await supplierStatus(staff, order.id, { status });
    const done = await app.inject({ method: 'POST', url: `/api/v1/orders/${order.id}/confirm-received`, headers: await authHeaders(customer) });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({ status: 'COMPLETED', actions: { canConfirmReceived: false } });
    const record = await prisma.commissionRecord.findFirstOrThrow({ where: { paymentId: payment.id } });
    expect(record.status).toBe('EARNED');
    expect(record.earnedAt).not.toBeNull();
    await eventually(async () => (await prisma.notification.count({ where: { userId: staff.id, type: 'ORDER_COMPLETED' } })) === 1);
    const again = await app.inject({ method: 'POST', url: `/api/v1/orders/${order.id}/confirm-received`, headers: await authHeaders(customer) });
    expect(again.statusCode).toBe(200);
  });

  it('confirm-received also works while OUT_FOR_DELIVERY (goods arrived before staff updated the status)', async () => {
    const { order } = await paidOrder();
    for (const status of ['CONFIRMED', 'PROCESSING', 'OUT_FOR_DELIVERY']) await supplierStatus(staff, order.id, { status });
    const done = await app.inject({ method: 'POST', url: `/api/v1/orders/${order.id}/confirm-received`, headers: await authHeaders(customer) });
    expect(done.json().status).toBe('COMPLETED');
    const events = await prisma.orderStatusEvent.findMany({ where: { orderId: order.id }, orderBy: { createdAt: 'asc' } });
    expect(events.slice(-2).map((event) => [event.fromStatus, event.toStatus])).toEqual([
      ['OUT_FOR_DELIVERY', 'DELIVERED'],
      ['DELIVERED', 'COMPLETED'],
    ]);
  });

  it('expiry job: unpaid checkouts past the window expire and release stock (pending payments are waited for)', async () => {
    expect(await runJobOnce(EXPIRE_UNPAID_JOB)).toBe(true);
    const product = await createProduct({ supplierId: (await createHouse()).storeId, price: 1000, stockQuantity: 5 });
    await addToCart(app, customer, product.id, 2);
    const { orderGroup } = await checkout(app, customer, (await createAddress(customer.id)).id);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity).toBe(3);

    const later = new Date(Date.now() + 31 * 60_000);
    const attempt = await createOrderPayment(orderGroup.id, customer.id, orderGroup.total);
    expect(await expireUnpaidOrderGroups(later)).toEqual({ expired: 0, skipped: 1 });
    await prisma.payment.update({ where: { id: attempt.id }, data: { status: 'EXPIRED' } });
    expect(await expireUnpaidOrderGroups(later)).toEqual({ expired: 1, skipped: 0 });

    const group = await prisma.orderGroup.findUniqueOrThrow({ where: { id: orderGroup.id }, include: { orders: true } });
    expect(group.status).toBe('EXPIRED');
    expect(group.orders.every((order) => order.status === 'CANCELLED' && order.stockReleasedAt !== null)).toBe(true);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity).toBe(5);
    expect(await prisma.notification.count({ where: { userId: customer.id, type: 'ORDER_EXPIRED' } })).toBe(1);
    // Idempotent
    expect(await expireUnpaidOrderGroups(later)).toEqual({ expired: 0, skipped: 0 });
  });

  it('auto-complete job: DELIVERED orders complete after 3 days', async () => {
    expect(await runJobOnce(AUTO_COMPLETE_JOB)).toBe(true);
    const { order, payment } = await paidOrder();
    for (const status of ['CONFIRMED', 'PROCESSING', 'OUT_FOR_DELIVERY', 'DELIVERED']) await supplierStatus(staff, order.id, { status });
    expect(await autoCompleteDeliveredOrders(new Date(Date.now() + 2 * 86_400_000))).toEqual({ completed: 0 });
    expect(await autoCompleteDeliveredOrders(new Date(Date.now() + 3 * 86_400_000 + 60_000))).toEqual({ completed: 1 });
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('COMPLETED');
    expect((await prisma.commissionRecord.findFirstOrThrow({ where: { paymentId: payment.id } })).status).toBe('EARNED');
  });

  it('lists paid house orders for staff with stage counts and notifies ORDERS staff of new orders', async () => {
    const { order } = await paidOrder(3);
    await eventually(async () => (await prisma.notification.count({ where: { userId: staff.id, type: 'NEW_ORDER' } })) === 1);
    const notice = await prisma.notification.findFirstOrThrow({ where: { userId: staff.id, type: 'NEW_ORDER' } });
    expect((notice.data as { route: string }).route).toBe(`/admin/orders/${order.id}`);
    const headers = await authHeaders(staff);
    const list = await app.inject({ method: 'GET', url: '/api/v1/admin/orders?stage=TO_CONFIRM', headers });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json()).toMatchObject({ total: 1, counts: { TO_CONFIRM: 1, TO_DISPATCH: 0 }, items: [{ id: order.id, stage: 'TO_CONFIRM' }] });
    expect(JSON.stringify(list.json())).not.toMatch(/commission/i);
    const detail = await app.inject({ method: 'GET', url: `/api/v1/admin/orders/${order.id}`, headers });
    expect(detail.json()).toMatchObject({ id: order.id, actions: { canCancel: true, nextStatuses: ['CONFIRMED'] } });
    expect(detail.json().items[0]).toMatchObject({ quantity: 3 });
  });
});
