/**
 * Account area authorization: every endpoint the Profile tab, its settings screens and the notification
 * centre use requires a session, and a user can never read or change another user's profile, addresses,
 * notifications, preferences, orders or projects (IDOR attempts answer 404 and change nothing).
 */
import type { FastifyInstance, InjectOptions } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { notify } from '../../src/modules/notifications/service';
import { authHeaders, buildTestApp, createProduct, createUser, getArea, getCity, resetDb } from '../helpers';
import { addToCart, checkout, createAddress, createMediaRow } from '../orders/helpers';
import { Api, submittedProject } from '../projects/helpers';

describe('account area authorization', () => {
  let app: FastifyInstance;
  let alice: User;
  let mallory: User;

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
    alice = await createUser({ name: 'Alice Owner', phoneVerified: true });
    mallory = await createUser({ name: 'Mallory Other', phoneVerified: true });
  });

  async function as(user: User, options: InjectOptions) {
    return app.inject({ ...options, headers: { ...(options.headers as Record<string, string> | undefined), ...(await authHeaders(user)) } });
  }

  it('rejects every account endpoint without a valid session (401)', async () => {
    const id = '01a1ff6f-750e-74cf-b989-6d3acb0bdf3d';
    const endpoints: InjectOptions[] = [
      { method: 'GET', url: '/api/v1/me' },
      { method: 'PATCH', url: '/api/v1/me', payload: { name: 'Hacker' } },
      { method: 'GET', url: '/api/v1/me/identities' },
      { method: 'GET', url: '/api/v1/me/sessions' },
      { method: 'GET', url: '/api/v1/me/addresses' },
      { method: 'POST', url: '/api/v1/me/addresses', payload: {} },
      { method: 'GET', url: `/api/v1/me/addresses/${id}` },
      { method: 'PATCH', url: `/api/v1/me/addresses/${id}`, payload: { label: 'x' } },
      { method: 'DELETE', url: `/api/v1/me/addresses/${id}` },
      { method: 'POST', url: `/api/v1/me/addresses/${id}/default` },
      { method: 'GET', url: '/api/v1/notifications' },
      { method: 'GET', url: '/api/v1/notifications/unread-count' },
      { method: 'POST', url: `/api/v1/notifications/${id}/read` },
      { method: 'POST', url: '/api/v1/notifications/read-all' },
      { method: 'GET', url: '/api/v1/notifications/preferences' },
      { method: 'PUT', url: '/api/v1/notifications/preferences', payload: { categories: [{ category: 'PROMOTIONS', push: false }] } },
      { method: 'GET', url: '/api/v1/orders' },
      { method: 'GET', url: `/api/v1/orders/${id}` },
      { method: 'GET', url: '/api/v1/projects' },
      { method: 'GET', url: `/api/v1/projects/${id}` },
      { method: 'GET', url: '/api/v1/cart' },
    ];
    for (const endpoint of endpoints) {
      const anonymous = await app.inject(endpoint);
      expect(anonymous.statusCode, `${endpoint.method} ${endpoint.url}`).toBe(401);
      const forged = await app.inject({ ...endpoint, headers: { authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.e30.forged' } });
      expect(forged.statusCode, `${endpoint.method} ${endpoint.url} (forged token)`).toBe(401);
    }
  });

  it('validates input on the profile and preference endpoints (400, nothing changed)', async () => {
    const badName = await as(alice, { method: 'PATCH', url: '/api/v1/me', payload: { name: '' } });
    expect(badName.statusCode).toBe(400);
    const badCity = await as(alice, { method: 'PATCH', url: '/api/v1/me', payload: { cityId: 'islamabad' } });
    expect(badCity.statusCode).toBe(400);
    const badPreference = await as(alice, { method: 'PUT', url: '/api/v1/notifications/preferences', payload: { categories: [{ category: 'EVERYTHING', push: 'yes' }] } });
    expect(badPreference.statusCode).toBe(400);
    const badPage = await as(alice, { method: 'GET', url: '/api/v1/notifications?page=0&pageSize=1000' });
    expect(badPage.statusCode).toBe(400);
    const badId = await as(alice, { method: 'POST', url: '/api/v1/notifications/not-a-uuid/read' });
    expect(badId.statusCode).toBe(400);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: alice.id } })).name).toBe('Alice Owner');
  });

  it('profile: PATCH /me only changes the caller and refuses someone else’s photo', async () => {
    const malloryAvatar = await createMediaRow(mallory.id, 'AVATAR');
    const steal = await as(alice, { method: 'PATCH', url: '/api/v1/me', payload: { avatarMediaId: malloryAvatar.id } });
    expect([400, 403, 404]).toContain(steal.statusCode);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: alice.id } })).avatarMediaId).toBeNull();

    // Unknown keys such as id/userId/roles are stripped: only the caller's name changes.
    const rename = await as(alice, { method: 'PATCH', url: '/api/v1/me', payload: { name: 'Alice Renamed', id: mallory.id, userId: mallory.id, roles: ['ADMIN'] } });
    expect(rename.statusCode, rename.body).toBe(200);
    expect(rename.json()).toMatchObject({ id: alice.id, name: 'Alice Renamed', roles: ['CUSTOMER'] });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: mallory.id } })).name).toBe('Mallory Other');
  });

  it('addresses: another user’s address is invisible and cannot be changed, defaulted or deleted', async () => {
    const city = await getCity('islamabad');
    const area = await getArea('islamabad', 'f-7');
    const created = await as(alice, {
      method: 'POST',
      url: '/api/v1/me/addresses',
      payload: { label: 'Home', contactName: 'Alice Owner', contactPhone: '0300 1234567', line1: 'House 5, Street 12', cityId: city.id, areaId: area.id },
    });
    expect(created.statusCode, created.body).toBe(201);
    const addressId = created.json().id as string;
    await createAddress(mallory.id);

    for (const attempt of [
      { method: 'GET', url: `/api/v1/me/addresses/${addressId}` },
      { method: 'PATCH', url: `/api/v1/me/addresses/${addressId}`, payload: { line1: 'Stolen street 1' } },
      { method: 'POST', url: `/api/v1/me/addresses/${addressId}/default` },
      { method: 'DELETE', url: `/api/v1/me/addresses/${addressId}` },
    ] satisfies InjectOptions[]) {
      const response = await as(mallory, attempt);
      expect(response.statusCode, `${attempt.method} ${attempt.url}`).toBe(404);
    }
    const list = await as(mallory, { method: 'GET', url: '/api/v1/me/addresses' });
    expect(list.json().items.map((item: { id: string }) => item.id)).not.toContain(addressId);
    const stored = await prisma.address.findUniqueOrThrow({ where: { id: addressId } });
    expect(stored).toMatchObject({ userId: alice.id, line1: 'House 5, Street 12', isDefault: true });
    // A body userId is ignored: the address is always created for the caller.
    const sneaky = await as(mallory, {
      method: 'POST',
      url: '/api/v1/me/addresses',
      payload: { userId: alice.id, contactName: 'Mallory Other', contactPhone: '03001234567', line1: 'House 9, Street 9', cityId: city.id },
    });
    expect(sneaky.statusCode, sneaky.body).toBe(201);
    expect((await prisma.address.findUniqueOrThrow({ where: { id: sneaky.json().id } })).userId).toBe(mallory.id);
  });

  it('notifications: another user’s notification cannot be listed or marked read; read-all and preferences stay per user', async () => {
    const aliceNotice = await notify({ userId: alice.id, type: 'ORDER_CONFIRMED', title: 'Order confirmed', body: 'Your order is confirmed.', category: 'ORDERS', data: { route: '/orders' } });
    await notify({ userId: mallory.id, type: 'ORDER_CONFIRMED', title: 'Order confirmed', body: 'Mallory order.', category: 'ORDERS' });
    expect(aliceNotice).not.toBeNull();

    const read = await as(mallory, { method: 'POST', url: `/api/v1/notifications/${aliceNotice}/read` });
    expect(read.statusCode).toBe(404);
    const readAll = await as(mallory, { method: 'POST', url: '/api/v1/notifications/read-all', payload: {} });
    expect(readAll.json()).toMatchObject({ updated: 1, unreadCount: 0 });
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: aliceNotice ?? '' } })).readAt).toBeNull();

    const list = await as(mallory, { method: 'GET', url: '/api/v1/notifications' });
    expect(list.json().items.map((item: { id: string }) => item.id)).not.toContain(aliceNotice);
    const count = await as(alice, { method: 'GET', url: '/api/v1/notifications/unread-count' });
    expect(count.json().count).toBe(1);

    const prefs = await as(mallory, { method: 'PUT', url: '/api/v1/notifications/preferences', payload: { categories: [{ category: 'PROMOTIONS', push: false, inApp: false }] } });
    expect(prefs.statusCode, prefs.body).toBe(200);
    expect(await prisma.notificationPreference.count({ where: { userId: alice.id } })).toBe(0);

    const own = await as(alice, { method: 'POST', url: `/api/v1/notifications/${aliceNotice}/read` });
    expect(own.statusCode).toBe(200);
    expect(own.json()).toMatchObject({ id: aliceNotice, read: true, route: '/orders' });
  });

  it('orders: another customer’s order, checkout and cart lines are not reachable', async () => {
    const product = await createProduct({ price: 2500 });
    await addToCart(app, alice, product.id, 2);
    const address = await createAddress(alice.id);
    const placed = await checkout(app, alice, address.id);
    const orderId = placed.orderGroup.orders[0]?.id ?? '';

    expect((await as(mallory, { method: 'GET', url: `/api/v1/orders/${orderId}` })).statusCode).toBe(404);
    expect((await as(mallory, { method: 'GET', url: `/api/v1/orders/groups/${placed.orderGroup.id}` })).statusCode).toBe(404);
    expect((await as(mallory, { method: 'POST', url: `/api/v1/orders/${orderId}/cancel`, payload: { reason: 'Not mine but cancel it' } })).statusCode).toBe(404);
    const malloryOrders = await as(mallory, { method: 'GET', url: '/api/v1/orders' });
    expect(malloryOrders.json().total).toBe(0);
    expect((await as(alice, { method: 'GET', url: `/api/v1/orders/${orderId}` })).statusCode).toBe(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('AWAITING_PAYMENT');

    // Cart lines are looked up through the caller's own cart.
    const other = await createProduct({ price: 900 });
    await addToCart(app, alice, other.id, 1);
    const line = await prisma.cartItem.findFirstOrThrow({ where: { productId: other.id } });
    expect((await as(mallory, { method: 'PATCH', url: `/api/v1/cart/items/${line.id}`, payload: { quantity: 5 } })).statusCode).toBe(404);
    expect((await as(mallory, { method: 'DELETE', url: `/api/v1/cart/items/${line.id}` })).statusCode).toBe(404);
    expect((await prisma.cartItem.findUniqueOrThrow({ where: { id: line.id } })).quantity).toBe(1);
  });

  it('projects: another customer’s project is not reachable', async () => {
    const api = new Api(app);
    const project = await submittedProject(api, alice);
    expect((await as(mallory, { method: 'GET', url: `/api/v1/projects/${project.id}` })).statusCode).toBe(404);
    const malloryProjects = await as(mallory, { method: 'GET', url: '/api/v1/projects' });
    expect(malloryProjects.json().items.map((item: { id: string }) => item.id)).not.toContain(project.id);
    expect((await as(alice, { method: 'GET', url: `/api/v1/projects/${project.id}` })).statusCode).toBe(200);
  });
});
