import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { flushNotificationDeliveries, notify } from '../../src/modules/notifications/service';
import { authHeaders, buildTestApp, createUser, resetDb } from '../helpers';
import { createPushToken } from './helpers';

describe('/api/v1/notifications', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
  });
  afterEach(async () => {
    await flushNotificationDeliveries();
  });

  async function seedInbox(userId: string) {
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const id = await notify({
        userId,
        type: i % 2 === 0 ? 'ORDER_CONFIRMED' : 'QUOTATION_RECEIVED',
        title: `Notice ${i}`,
        body: `Body ${i}`,
        category: i % 2 === 0 ? 'ORDERS' : 'PROJECTS',
        data: { route: i % 2 === 0 ? `/order/${i}` : 'https://evil.example', orderId: String(i) },
      });
      ids.push(id as string);
    }
    return ids;
  }

  it('requires authentication', async () => {
    for (const [method, url] of [
      ['GET', '/api/v1/notifications'],
      ['GET', '/api/v1/notifications/unread-count'],
      ['POST', '/api/v1/notifications/read-all'],
      ['GET', '/api/v1/notifications/preferences'],
    ] as const) {
      const res = await app.inject({ method, url });
      expect(res.statusCode, url).toBe(401);
    }
  });

  it('lists the user\'s notifications newest first with pagination, filters and unreadCount', async () => {
    const user = await createUser();
    const other = await createUser();
    const ids = await seedInbox(user.id);
    await notify({ userId: other.id, type: 'X', title: 'Not yours', body: 'x' });
    const headers = await authHeaders(user);

    const page1 = await app.inject({ method: 'GET', url: '/api/v1/notifications?page=1&pageSize=2', headers });
    expect(page1.statusCode).toBe(200);
    const body = page1.json();
    expect(body).toMatchObject({ page: 1, pageSize: 2, total: 5, hasMore: true, unreadCount: 5 });
    expect(body.items.map((n: { id: string }) => n.id)).toEqual([ids[4], ids[3]]);
    expect(body.items[0]).toMatchObject({ title: 'Notice 4', category: 'ORDERS', route: '/order/4', read: false, readAt: null, data: { orderId: '4' } });
    // Unsafe routes are never returned as deep links.
    expect(body.items[1].route).toBeNull();
    expect(JSON.stringify(body)).not.toContain('pushStatus');

    const orders = await app.inject({ method: 'GET', url: '/api/v1/notifications?category=ORDERS', headers });
    expect(orders.json().total).toBe(3);
    const bad = await app.inject({ method: 'GET', url: '/api/v1/notifications?category=CASH', headers });
    expect(bad.statusCode).toBe(400);
  });

  it('marks one read (idempotent, owner only) and all read, updating unread counts', async () => {
    const user = await createUser();
    const intruder = await createUser();
    const ids = await seedInbox(user.id);
    const headers = await authHeaders(user);

    const first = await app.inject({ method: 'POST', url: `/api/v1/notifications/${ids[0]}/read`, headers });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ id: ids[0], read: true, readAt: expect.any(String) });
    const again = await app.inject({ method: 'POST', url: `/api/v1/notifications/${ids[0]}/read`, headers });
    expect(again.json().readAt).toBe(first.json().readAt);

    const stolen = await app.inject({ method: 'POST', url: `/api/v1/notifications/${ids[1]}/read`, headers: await authHeaders(intruder) });
    expect(stolen.statusCode).toBe(404);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: ids[1] as string } })).readAt).toBeNull();

    const counts = await app.inject({ method: 'GET', url: '/api/v1/notifications/unread-count', headers });
    expect(counts.json()).toEqual({ count: 4, byCategory: { ACCOUNT: 0, PROJECTS: 2, ORDERS: 2, PAYMENTS: 0, AI: 0, PROMOTIONS: 0 } });

    const ordersRead = await app.inject({ method: 'POST', url: '/api/v1/notifications/read-all', headers, payload: { category: 'ORDERS' } });
    expect(ordersRead.json()).toEqual({ updated: 2, unreadCount: 2 });
    const allRead = await app.inject({ method: 'POST', url: '/api/v1/notifications/read-all', headers });
    expect(allRead.json()).toEqual({ updated: 2, unreadCount: 0 });
    const unreadOnly = await app.inject({ method: 'GET', url: '/api/v1/notifications?unreadOnly=true', headers });
    expect(unreadOnly.json().total).toBe(0);

    const missing = await app.inject({ method: 'POST', url: '/api/v1/notifications/not-a-uuid/read', headers });
    expect(missing.statusCode).toBe(400);
  });

  it('returns default preferences with supported and locked channels', async () => {
    const user = await createUser({ email: 'prefs@example.com', emailVerified: true, phoneVerified: true });
    await createPushToken(user.id);
    const res = await app.inject({ method: 'GET', url: '/api/v1/notifications/preferences', headers: await authHeaders(user) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.categories.map((c: { category: string }) => c.category)).toEqual(['ACCOUNT', 'PROJECTS', 'ORDERS', 'PAYMENTS', 'AI', 'PROMOTIONS']);
    expect(body.categories[0]).toMatchObject({
      category: 'ACCOUNT',
      push: true,
      email: true,
      sms: false,
      inApp: true,
      locked: { inApp: true, email: true, push: false, sms: false },
      supported: { sms: false },
    });
    expect(body.categories[1]).toMatchObject({ category: 'PROJECTS', push: true, email: true, sms: false, inApp: true });
    expect(body.categories[5]).toMatchObject({ category: 'PROMOTIONS', email: false, sms: false, supported: { email: false, sms: false } });
    expect(body.channels).toEqual({
      push: { activeDevices: 1 },
      email: { address: 'prefs@example.com', verified: true, enabled: true },
      sms: { phone: user.phone, verified: true, enabled: true },
    });
  });

  it('updates preferences per category and channel; rejects unsupported or locked changes', async () => {
    const user = await createUser();
    const headers = await authHeaders(user);
    const res = await app.inject({
      method: 'PUT',
      url: '/api/v1/notifications/preferences',
      headers,
      payload: { categories: [{ category: 'PROMOTIONS', push: false }, { category: 'PAYMENTS', sms: true, email: false }] },
    });
    expect(res.statusCode).toBe(200);
    const byCategory = Object.fromEntries(res.json().categories.map((c: { category: string }) => [c.category, c]));
    expect(byCategory.PROMOTIONS).toMatchObject({ push: false, inApp: true });
    expect(byCategory.PAYMENTS).toMatchObject({ push: true, email: false, sms: true, inApp: true });

    // Partial update keeps the other channels.
    const second = await app.inject({ method: 'PUT', url: '/api/v1/notifications/preferences', headers, payload: { categories: [{ category: 'PAYMENTS', push: false }] } });
    expect(Object.fromEntries(second.json().categories.map((c: { category: string }) => [c.category, c])).PAYMENTS).toMatchObject({ push: false, email: false, sms: true });

    const smsPromos = await app.inject({ method: 'PUT', url: '/api/v1/notifications/preferences', headers, payload: { categories: [{ category: 'PROMOTIONS', sms: true }] } });
    expect(smsPromos.statusCode).toBe(400);
    expect(smsPromos.json().error.details.fields['categories.0.sms']).toMatch(/not available/);
    const muteSecurity = await app.inject({ method: 'PUT', url: '/api/v1/notifications/preferences', headers, payload: { categories: [{ category: 'ACCOUNT', inApp: false }] } });
    expect(muteSecurity.statusCode).toBe(400);
    const duplicate = await app.inject({
      method: 'PUT',
      url: '/api/v1/notifications/preferences',
      headers,
      payload: { categories: [{ category: 'ORDERS', push: false }, { category: 'ORDERS', push: true }] },
    });
    expect(duplicate.statusCode).toBe(400);

    // notify() honours the stored preference.
    await prisma.notificationPreference.update({ where: { userId_category: { userId: user.id, category: 'PROMOTIONS' } }, data: { inApp: false } });
    expect(await notify({ userId: user.id, type: 'SPONSORED_LISTING_ENDED', title: 'x', body: 'x', category: 'PROMOTIONS' })).toBeNull();
  });
});
