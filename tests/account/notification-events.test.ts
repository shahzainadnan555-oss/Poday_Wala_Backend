/**
 * "Everything comes into notifications": the customer's order lifecycle lands in the inbox with deep links
 * the app can open (order placed + paid, Poday Wala staff status changes).
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { authHeaders, buildTestApp, createHouse, createProduct, createSupplier, createUser, resetDb } from '../helpers';
import { addToCart, checkout, createAddress, eventually, payGroup } from '../orders/helpers';

describe('order notifications for the customer', () => {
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

  it('a paid Poday Wala checkout sends "Order placed" linking to the order, and staff status changes follow', async () => {
    const house = await createHouse();
    const staff = await createUser({ roles: ['ADMIN'], activeRole: 'ADMIN', adminPermissions: ['ORDERS'] });
    const product = await createProduct({ supplierId: house.storeId, price: 3000 });
    await addToCart(app, customer, product.id, 1);
    const address = await createAddress(customer.id);
    const placed = await checkout(app, customer, address.id);
    const order = placed.orderGroup.orders[0];
    if (!order) throw new Error('no order');
    await payGroup(placed.orderGroup.id, customer.id, placed.payment.amount);

    await eventually(async () => (await prisma.notification.count({ where: { userId: customer.id, type: 'ORDER_PLACED' } })) === 1);
    const notice = await prisma.notification.findFirstOrThrow({ where: { userId: customer.id, type: 'ORDER_PLACED' } });
    expect(notice).toMatchObject({ category: 'ORDERS', title: 'Order placed' });
    expect(notice.body).toContain('Poday Wala');
    expect(notice.data).toMatchObject({ route: `/order/${order.id}`, orderId: order.id, groupId: placed.orderGroup.id });
    // Staff with ORDERS get the "New paid order" notice (never the customer's), linking to the admin app.
    await eventually(async () => (await prisma.notification.count({ where: { userId: staff.id, type: 'NEW_ORDER' } })) === 1);
    const staffNotice = await prisma.notification.findFirstOrThrow({ where: { userId: staff.id, type: 'NEW_ORDER' } });
    expect(staffNotice.data).toMatchObject({ route: `/admin/orders/${order.id}` });
    expect(await prisma.notification.count({ where: { userId: staff.id, type: 'ORDER_PLACED' } })).toBe(0);
    expect(await prisma.notification.count({ where: { userId: house.userId } })).toBe(0);

    const confirm = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/orders/${order.id}/status`,
      headers: await authHeaders(staff),
      payload: { status: 'CONFIRMED' },
    });
    expect(confirm.statusCode, confirm.body).toBe(200);
    await eventually(async () => (await prisma.notification.count({ where: { userId: customer.id, type: 'ORDER_CONFIRMED' } })) === 1);

    const inbox = await app.inject({ method: 'GET', url: '/api/v1/notifications', headers: await authHeaders(customer) });
    const types = inbox.json().items.map((item: { type: string }) => item.type);
    expect(types).toEqual(expect.arrayContaining(['ORDER_PLACED', 'ORDER_CONFIRMED']));
    for (const item of inbox.json().items as Array<{ route: string | null }>) expect(item.route).toMatch(/^\//);
  });

  it('a multi-supplier checkout links "Order placed" to the orders list', async () => {
    const a = await createSupplier();
    const b = await createSupplier();
    await addToCart(app, customer, (await createProduct({ supplierId: a.supplier.id, price: 1000 })).id, 1);
    await addToCart(app, customer, (await createProduct({ supplierId: b.supplier.id, price: 2000 })).id, 1);
    const address = await createAddress(customer.id);
    const placed = await checkout(app, customer, address.id);
    await payGroup(placed.orderGroup.id, customer.id, placed.payment.amount);
    await eventually(async () => (await prisma.notification.count({ where: { userId: customer.id, type: 'ORDER_PLACED' } })) === 1);
    const notice = await prisma.notification.findFirstOrThrow({ where: { userId: customer.id, type: 'ORDER_PLACED' } });
    expect(notice.data).toMatchObject({ route: `/orders?groupId=${placed.orderGroup.id}` });
    expect(notice.body).toMatch(/Your 2 orders/);
  });
});
