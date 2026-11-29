/**
 * WS2-C: marketing - home banners and discount codes (docs/api/admin.md §22) - MARKETING.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildTestApp, createHouse, getCity, prisma, resetDb } from '../helpers';
import { Api, createStaff } from './helpers';

let app: FastifyInstance;
let api: Api;

beforeAll(async () => {
  app = await buildTestApp();
  api = new Api(app);
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  await resetDb();
  await createHouse();
});

const ID = '00000000-0000-7000-8000-000000000000';

describe('marketing - access', () => {
  it('401 / 403 without MARKETING / 403 FIELD_TEAM-only on every route', async () => {
    const routes: Array<['GET' | 'POST' | 'PATCH', string, unknown]> = [
      ['GET', '/api/v1/admin/banners', undefined],
      ['POST', '/api/v1/admin/banners', { title: 'Spring sale' }],
      ['PATCH', `/api/v1/admin/banners/${ID}`, { title: 'X' }],
      ['GET', '/api/v1/admin/discount-codes', undefined],
      ['POST', '/api/v1/admin/discount-codes', { code: 'SAVE10', type: 'PERCENT', value: 10, appliesTo: 'ORDERS' }],
      ['PATCH', `/api/v1/admin/discount-codes/${ID}`, { active: false }],
    ];
    const other = await createStaff(['CATALOG', 'FINANCE', 'SETTINGS']);
    const crew = await createStaff(['FIELD_TEAM']);
    for (const [method, url, payload] of routes) {
      expect((await api.call(null, method, url, payload)).statusCode, url).toBe(401);
      expect((await api.call(other, method, url, payload)).statusCode, url).toBe(403);
      expect((await api.call(crew, method, url, payload)).statusCode, url).toBe(403);
    }
  });
});

describe('banners', () => {
  it('creates (isSponsored forced false), lists, updates and audits', async () => {
    const mk = await createStaff(['MARKETING']);
    const city = await getCity();
    const created = await api.ok<any>(
      mk,
      'POST',
      '/api/v1/admin/banners',
      { title: 'Spring sale', subtitle: 'Up to 20% off', imageKey: 'hero-garden', ctaLabel: 'Shop plants', ctaRoute: '/shop', cityId: city.id, startsAt: '2026-01-01', endsAt: '2099-01-01T00:00:00Z', isSponsored: true },
      201,
    );
    expect(created).toMatchObject({ title: 'Spring sale', isSponsored: false, audience: 'ALL', city: { id: city.id }, status: 'ACTIVE', startsAt: '2025-12-31T19:00:00.000Z' });
    expect((await prisma.homeBanner.findUniqueOrThrow({ where: { id: created.id } })).isSponsored).toBe(false);
    expect(await prisma.auditLog.count({ where: { action: 'admin.banner.create', entityId: created.id, actorUserId: mk.id } })).toBe(1);

    const list = await api.ok<any>(mk, 'GET', '/api/v1/admin/banners');
    expect(list.total).toBe(1);

    const updated = await api.ok<any>(mk, 'PATCH', `/api/v1/admin/banners/${created.id}`, { active: false, isSponsored: true, subtitle: null });
    expect(updated).toMatchObject({ active: false, status: 'INACTIVE', isSponsored: false, subtitle: null });
    expect(await prisma.auditLog.count({ where: { action: 'admin.banner.update', entityId: created.id } })).toBe(1);
    expect((await api.ok<any>(mk, 'GET', '/api/v1/admin/banners?active=true')).total).toBe(0);
  });

  it('validates input', async () => {
    const mk = await createStaff(['MARKETING']);
    const bad = [
      {},
      { title: 'X' },
      { title: 'Sale', ctaRoute: 'https://evil.example' },
      { title: 'Sale', audience: 'SUPPLIER' },
      { title: 'Sale', startsAt: '2026-05-01', endsAt: '2026-04-01' },
      { title: 'Sale', startsAt: 'tomorrow' },
      { title: 'Sale', cityId: ID },
      { title: 'Sale', imageMediaId: ID },
    ];
    for (const payload of bad) {
      const res = await api.call(mk, 'POST', '/api/v1/admin/banners', payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await api.call(mk, 'PATCH', `/api/v1/admin/banners/${ID}`, { title: 'Valid title' })).statusCode).toBe(404);
    const created = await api.ok<any>(mk, 'POST', '/api/v1/admin/banners', { title: 'Sale', startsAt: '2026-05-01' }, 201);
    expect((await api.call(mk, 'PATCH', `/api/v1/admin/banners/${created.id}`, { endsAt: '2026-04-01' })).statusCode).toBe(400);
  });
});

describe('discount codes', () => {
  it('creates uppercase codes, rejects duplicates with 409, lists, updates and audits', async () => {
    const mk = await createStaff(['MARKETING']);
    const created = await api.ok<any>(mk, 'POST', '/api/v1/admin/discount-codes', { code: ' save10 ', type: 'PERCENT', value: 10, maxDiscount: 1000, appliesTo: 'ORDERS', usageLimit: 100, perUserLimit: 1 }, 201);
    expect(created).toMatchObject({ code: 'SAVE10', type: 'PERCENT', value: 10, maxDiscount: 1000, appliesTo: 'ORDERS', usedCount: 0, active: true, status: 'ACTIVE' });
    const row = await prisma.discountCode.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.value).toBe(1000); // basis points
    expect(await prisma.auditLog.count({ where: { action: 'admin.discount_code.create', entityId: created.id, actorUserId: mk.id } })).toBe(1);

    const dup = await api.call(mk, 'POST', '/api/v1/admin/discount-codes', { code: 'Save10', type: 'FIXED', value: 200, appliesTo: 'BOOKINGS' });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('DISCOUNT_CODE_TAKEN');

    const fixed = await api.ok<any>(mk, 'POST', '/api/v1/admin/discount-codes', { code: 'AI200', type: 'FIXED', value: 200, appliesTo: 'AI_PACKAGES', startsAt: '2026-12-01' }, 201);
    expect(fixed).toMatchObject({ value: 200, status: 'SCHEDULED' });

    // legacy SUBSCRIPTIONS codes are never listed
    await prisma.discountCode.create({ data: { code: 'OLDPLAN', type: 'FIXED', value: 100, appliesTo: 'SUBSCRIPTIONS' } });
    const list = await api.ok<any>(mk, 'GET', '/api/v1/admin/discount-codes');
    expect(list.items.map((c: { code: string }) => c.code).sort()).toEqual(['AI200', 'SAVE10']);
    expect((await api.ok<any>(mk, 'GET', '/api/v1/admin/discount-codes?appliesTo=AI_PACKAGES')).total).toBe(1);

    const updated = await api.ok<any>(mk, 'PATCH', `/api/v1/admin/discount-codes/${created.id}`, { value: 15, active: false });
    expect(updated).toMatchObject({ value: 15, active: false, status: 'INACTIVE' });
    expect((await prisma.discountCode.findUniqueOrThrow({ where: { id: created.id } })).value).toBe(1500);
    expect(await prisma.auditLog.count({ where: { action: 'admin.discount_code.update', entityId: created.id } })).toBe(1);

    const rename = await api.call(mk, 'PATCH', `/api/v1/admin/discount-codes/${created.id}`, { code: 'ai200' });
    expect(rename.statusCode).toBe(409);
    expect((await api.call(mk, 'PATCH', `/api/v1/admin/discount-codes/${created.id}`, { value: 150 })).statusCode).toBe(400);
    expect((await api.call(mk, 'PATCH', `/api/v1/admin/discount-codes/${ID}`, { active: true })).statusCode).toBe(404);
  });

  it('validates scope, amounts, percent bounds and dates', async () => {
    const mk = await createStaff(['MARKETING']);
    const base = { code: 'OK10', type: 'PERCENT', value: 10, appliesTo: 'ORDERS' };
    const bad = [
      { ...base, appliesTo: 'SUBSCRIPTIONS' },
      { ...base, appliesTo: 'ADS' },
      { ...base, value: 0 },
      { ...base, value: 101 },
      { ...base, value: 12.5 },
      { ...base, type: 'FIXED', value: 99.5 },
      { ...base, maxDiscount: 10.5 },
      { ...base, code: 'A' },
      { ...base, code: 'NO SPACES' },
      { ...base, startsAt: '2026-05-02', endsAt: '2026-05-01' },
      { ...base, usageLimit: 1, perUserLimit: 5 },
      { ...base, type: 'BOGO' },
    ];
    for (const payload of bad) {
      expect((await api.call(mk, 'POST', '/api/v1/admin/discount-codes', payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(await prisma.discountCode.count()).toBe(0);
  });
});
