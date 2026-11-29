/**
 * Admin service prices / rate cards (docs/api/admin.md §5). A service with an active card shows "From Rs X
 * per sq ft"; without one it is "price on quotation" (public price null).
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { buildTestApp, createUser, getCategory, getCity, getUnit, resetDb } from '../helpers';
import { createHouse } from '../helpers/factories';
import { Api, createStaff } from './helpers';

type Card = { id: string; key: string; label: string; active: boolean; rate: number; city: { id: string } | null; category: { id: string } | null; priceLabel: string };

describe('admin rate cards', () => {
  let app: FastifyInstance;
  let api: Api;
  let catalog: User;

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
    catalog = await createStaff(['CATALOG']);
  });

  async function lawnService() {
    return prisma.service.findFirstOrThrow({ where: { name: 'Lawn grass installation' }, include: { category: true } });
  }

  async function cardBody(overrides: Record<string, unknown> = {}) {
    const service = await lawnService();
    const unit = await getUnit('PER_SQ_FT');
    return { key: 'grass_installation', label: 'Lawn grass installation (labour)', serviceId: service.id, unitId: unit.id, rate: 18, minCharge: 8000, notes: 'Labour only.', ...overrides };
  }

  it('creates, lists, filters and updates rate cards; the public service shows the price, none = price on quotation', async () => {
    const service = await lawnService();
    const islamabad = await getCity('islamabad');
    const rawalpindi = await getCity('rawalpindi');

    const publicPrice = async (cityId?: string) => {
      const response = await app.inject({ method: 'GET', url: `/api/v1/catalog/services/${service.id}${cityId ? `?cityId=${cityId}` : ''}` });
      expect(response.statusCode, response.body).toBe(200);
      const body = response.json();
      return (body.price ?? body.service?.price ?? null) as { rate: number } | null;
    };
    expect(await publicPrice()).toBeNull(); // no active card → "Price on quotation"

    const all = await api.ok<Card>(catalog, 'POST', '/api/v1/admin/rate-cards', await cardBody(), 201);
    expect(all).toMatchObject({ key: 'grass_installation', rate: 18, city: null, active: true, source: 'ADMIN', category: { id: service.categoryId }, priceLabel: 'From Rs 18 per sq ft' });
    const isb = await api.ok<Card>(catalog, 'POST', '/api/v1/admin/rate-cards', await cardBody({ cityId: islamabad.id, rate: 22 }), 201);
    expect(await prisma.auditLog.count({ where: { action: 'admin.rate_card.create' } })).toBe(2);

    expect(await publicPrice()).toMatchObject({ rate: 18 });
    expect(await publicPrice(islamabad.id)).toMatchObject({ rate: 22 });
    expect(await publicPrice(rawalpindi.id)).toMatchObject({ rate: 18 });

    const byCity = await api.ok<{ total: number; items: Card[] }>(catalog, 'GET', `/api/v1/admin/rate-cards?cityId=${islamabad.id}`);
    expect(byCity.items.map((card) => card.id)).toEqual([isb.id]);
    const byService = await api.ok<{ total: number }>(catalog, 'GET', `/api/v1/admin/rate-cards?serviceId=${service.id}&active=true`);
    expect(byService.total).toBe(2);

    const patched = await api.ok<Card>(catalog, 'PATCH', `/api/v1/admin/rate-cards/${isb.id}`, { rate: 25, label: 'Lawn grass (Islamabad)' });
    expect(patched).toMatchObject({ rate: 25, label: 'Lawn grass (Islamabad)', key: 'grass_installation', city: { id: islamabad.id } });
    expect(await prisma.auditLog.count({ where: { action: 'admin.rate_card.update', entityId: isb.id } })).toBe(1);
    const off = await api.ok<Card>(catalog, 'PATCH', `/api/v1/admin/rate-cards/${all.id}`, { active: false });
    expect(off.active).toBe(false);
    expect(await publicPrice(rawalpindi.id)).toBeNull();
    expect((await api.ok<{ total: number }>(catalog, 'GET', '/api/v1/admin/rate-cards?active=false')).total).toBe(1);
  });

  it('validates the key format and references (400) and refuses an active duplicate (409)', async () => {
    const plants = await getCategory('plants-soft-landscaping');
    const pavers = await getCategory('pavers-hard-landscaping');
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ key: 'Grass Installation' }, 'key'],
      [{ key: 'grass-installation' }, 'key'],
      [{ key: 'g' }, 'key'],
      [{ rate: 0 }, 'rate'],
      [{ rate: 12.5 }, 'rate'],
      [{ unitId: '00000000-0000-7000-8000-000000000000' }, 'unitId'],
      [{ serviceId: '00000000-0000-7000-8000-000000000000' }, 'serviceId'],
      [{ cityId: '00000000-0000-7000-8000-000000000000' }, 'cityId'],
      [{ categoryId: pavers.id }, 'categoryId'],
      [{ label: undefined }, 'label'],
    ];
    for (const [overrides, field] of cases) {
      const body = await cardBody(overrides);
      if ('label' in overrides && overrides.label === undefined) delete (body as Record<string, unknown>).label;
      const response = await api.call(catalog, 'POST', '/api/v1/admin/rate-cards', body);
      expect(response.statusCode, `${field}: ${response.body}`).toBe(400);
      expect(response.json().error.details.fields[field], field).toBeDefined();
    }
    // A category-level card (no service) is fine.
    const categoryCard = await api.ok<Card>(catalog, 'POST', '/api/v1/admin/rate-cards', await cardBody({ key: 'plant_installation', serviceId: null, categoryId: plants.id }), 201);
    expect(categoryCard).toMatchObject({ category: { id: plants.id }, service: null });

    await api.ok(catalog, 'POST', '/api/v1/admin/rate-cards', await cardBody(), 201);
    const twin = await api.call(catalog, 'POST', '/api/v1/admin/rate-cards', await cardBody());
    expect(twin.statusCode).toBe(409);
    expect(twin.json().error.details.reason).toBe('DUPLICATE');
    // An inactive twin is allowed (history).
    expect((await api.call(catalog, 'POST', '/api/v1/admin/rate-cards', await cardBody({ active: false }))).statusCode).toBe(201);
  });

  async function del(id: string): Promise<{ deleted: boolean; rateCard: Card | null }> {
    const response = await api.call(catalog, 'DELETE', `/api/v1/admin/rate-cards/${id}`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  }

  it('DELETE hard-deletes an unused card and only deactivates a card used by a saved estimate', async () => {
    const unused = await api.ok<Card>(catalog, 'POST', '/api/v1/admin/rate-cards', await cardBody(), 201);
    const removed = await del(unused.id);
    expect(removed).toEqual({ deleted: true, rateCard: null });
    expect(await prisma.rateCard.findUnique({ where: { id: unused.id } })).toBeNull();
    expect(await prisma.auditLog.count({ where: { action: 'admin.rate_card.delete', entityId: unused.id } })).toBe(1);

    const used = await api.ok<Card>(catalog, 'POST', '/api/v1/admin/rate-cards', await cardBody(), 201);
    const customer = await createUser();
    await prisma.savedEstimate.create({
      data: { userId: customer.id, calculator: 'grass', inputs: {}, result: { lines: [{ sourceRef: { type: 'RATE_CARD', id: used.id, key: used.key } }] } },
    });
    const soft = await del(used.id);
    expect(soft).toMatchObject({ deleted: false, rateCard: { id: used.id, active: false } });
    expect(await prisma.rateCard.findUniqueOrThrow({ where: { id: used.id } })).toMatchObject({ active: false });
    expect(await prisma.auditLog.count({ where: { action: 'admin.rate_card.deactivate', entityId: used.id } })).toBe(1);

    expect((await api.call(catalog, 'DELETE', `/api/v1/admin/rate-cards/${unused.id}`)).statusCode).toBe(404);
    expect((await api.call(catalog, 'DELETE', '/api/v1/admin/rate-cards/not-a-uuid')).statusCode).toBe(400);
  });

  it('every endpoint: 401 without a session, 403 without CATALOG and for FIELD_TEAM-only staff', async () => {
    const card = await prisma.rateCard.create({ data: { key: 'grass_installation', label: 'Grass', unitId: (await getUnit('PER_SQ_FT')).id, rate: 18 } });
    const others = [await createStaff(['ORDERS', 'SETTINGS', 'PROJECTS', 'FINANCE']), await createStaff(['FIELD_TEAM']), await createUser()];
    const body = await cardBody({ key: 'other_key' });
    for (const [method, url, payload] of [
      ['GET', '/api/v1/admin/rate-cards', undefined],
      ['POST', '/api/v1/admin/rate-cards', body],
      ['PATCH', `/api/v1/admin/rate-cards/${card.id}`, { rate: 1 }],
      ['DELETE', `/api/v1/admin/rate-cards/${card.id}`, undefined],
    ] as const) {
      expect((await api.call(null, method, url, payload)).statusCode, `anon ${method}`).toBe(401);
      for (const user of others) expect((await api.call(user, method, url, payload)).statusCode, `${method} ${url}`).toBe(403);
    }
    expect(await prisma.rateCard.findMany()).toMatchObject([{ id: card.id, rate: 18 }]);
    const superAdmin = await createStaff(['SUPER_ADMIN']);
    expect((await api.call(superAdmin, 'GET', '/api/v1/admin/rate-cards')).statusCode).toBe(200);
  });
});
