/**
 * Admin cities & areas (§18): list, open/close cities, add / edit areas, guards, validation, audit.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildTestApp, createHouse, createUser, getArea, getCity, prisma, resetDb } from '../helpers';
import { Api, createStaff, createSuperAdmin } from './helpers';

type City = { id: string; name: string; slug: string; status: string; isPilot: boolean; sortOrder: number; areaCount: number; totalAreaCount: number; province: { code: string } };
type Area = { id: string; cityId: string; name: string; slug: string; active: boolean; lat: number | null; lng: number | null };

describe('admin locations', () => {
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

  it('guards every route: 401, 403 without SETTINGS, 403 for FIELD_TEAM-only', async () => {
    const city = await getCity('islamabad');
    const area = await getArea('islamabad', 'f-7');
    const routes: Array<['GET' | 'POST' | 'PATCH', string, unknown]> = [
      ['GET', '/api/v1/admin/locations/cities', undefined],
      ['PATCH', `/api/v1/admin/locations/cities/${city.id}`, { isPilot: true }],
      ['GET', `/api/v1/admin/locations/cities/${city.id}/areas`, undefined],
      ['POST', `/api/v1/admin/locations/cities/${city.id}/areas`, { name: 'G-99' }],
      ['PATCH', `/api/v1/admin/locations/cities/${city.id}/areas/${area.id}`, { active: false }],
    ];
    const finance = await createStaff(['FINANCE']);
    const crew = await createStaff(['FIELD_TEAM']);
    const customer = await createUser({ phoneVerified: true });
    for (const [method, url, body] of routes) {
      expect((await api.call(null, method, url, body)).statusCode, `${method} ${url}`).toBe(401);
      for (const user of [finance, crew, customer]) expect((await api.call(user, method, url, body)).statusCode, `${method} ${url}`).toBe(403);
    }
    expect(await prisma.auditLog.count()).toBe(0);
  });

  it('lists every city (all statuses) and updates status / pilot / sort order with an audit row', async () => {
    const staff = await createStaff(['SETTINGS']);
    const list = await api.ok<{ items: City[] }>(staff, 'GET', '/api/v1/admin/locations/cities');
    expect(list.items.length).toBeGreaterThan(1);
    const isb = list.items.find((c) => c.slug === 'islamabad');
    expect(isb).toMatchObject({ status: 'ACTIVE', province: { code: expect.any(String) } });
    expect(isb!.totalAreaCount).toBeGreaterThanOrEqual(isb!.areaCount);

    const other = list.items.find((c) => c.slug !== 'islamabad')!;
    const updated = await api.ok<City>(staff, 'PATCH', `/api/v1/admin/locations/cities/${other.id}`, { status: 'INACTIVE', isPilot: false, sortOrder: 77 });
    expect(updated).toMatchObject({ id: other.id, status: 'INACTIVE', isPilot: false, sortOrder: 77 });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'admin.location.city.update', entityId: other.id } });
    expect(audit).toMatchObject({ actorUserId: staff.id, entityType: 'City', after: { status: 'INACTIVE', sortOrder: 77 } });
    // Still listed for admins (public lists hide INACTIVE cities).
    const again = await api.ok<{ items: City[] }>(staff, 'GET', '/api/v1/admin/locations/cities');
    expect(again.items.find((c) => c.id === other.id)?.status).toBe('INACTIVE');
  });

  it('validates city updates and 404s unknown cities', async () => {
    const staff = await createSuperAdmin();
    const city = await getCity('islamabad');
    expect((await api.call(staff, 'PATCH', `/api/v1/admin/locations/cities/${city.id}`, { status: 'OPEN' })).statusCode).toBe(400);
    expect((await api.call(staff, 'PATCH', `/api/v1/admin/locations/cities/${city.id}`, {})).statusCode).toBe(400);
    expect((await api.call(staff, 'PATCH', `/api/v1/admin/locations/cities/${city.id}`, { sortOrder: -1 })).statusCode).toBe(400);
    expect((await api.call(staff, 'PATCH', '/api/v1/admin/locations/cities/not-a-uuid', { isPilot: true })).statusCode).toBe(400);
    expect((await api.call(staff, 'PATCH', '/api/v1/admin/locations/cities/01900000-0000-7000-8000-000000000000', { isPilot: true })).statusCode).toBe(404);
  });

  it('lists, adds and edits areas (inactive areas stay listed for admins)', async () => {
    const staff = await createStaff(['SETTINGS']);
    const city = await getCity('islamabad');
    const before = await api.ok<{ items: Area[] }>(staff, 'GET', `/api/v1/admin/locations/cities/${city.id}/areas`);
    expect(before.items.some((a) => a.slug === 'f-7')).toBe(true);

    const created = await api.ok<Area>(staff, 'POST', `/api/v1/admin/locations/cities/${city.id}/areas`, { name: 'Park View City', lat: 33.68, lng: 73.05 }, 201);
    expect(created).toMatchObject({ cityId: city.id, name: 'Park View City', slug: 'park-view-city', active: true, lat: 33.68 });
    expect(await prisma.auditLog.count({ where: { action: 'admin.location.area.create', entityId: created.id, actorUserId: staff.id } })).toBe(1);

    const dup = await api.call(staff, 'POST', `/api/v1/admin/locations/cities/${city.id}/areas`, { name: 'Park view  city' });
    expect(dup.statusCode).toBe(409);
    expect((await api.call(staff, 'POST', `/api/v1/admin/locations/cities/${city.id}/areas`, { name: 'X' })).statusCode).toBe(400);
    expect((await api.call(staff, 'POST', `/api/v1/admin/locations/cities/${city.id}/areas`, { name: 'Abroad', lat: 51.5 })).statusCode).toBe(400);
    expect((await api.call(staff, 'POST', `/api/v1/admin/locations/cities/${city.id}/areas`, { name: 'Bad slug', slug: 'Bad Slug!' })).statusCode).toBe(400);

    const edited = await api.ok<Area>(staff, 'PATCH', `/api/v1/admin/locations/cities/${city.id}/areas/${created.id}`, { name: 'Park View', active: false, lat: null });
    expect(edited).toMatchObject({ name: 'Park View', active: false, lat: null, slug: 'park-view-city' });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'admin.location.area.update', entityId: created.id } });
    expect(audit).toMatchObject({ before: { name: 'Park View City', active: true }, after: { name: 'Park View', active: false } });
    const after = await api.ok<{ items: Area[] }>(staff, 'GET', `/api/v1/admin/locations/cities/${city.id}/areas`);
    expect(after.items.find((a) => a.id === created.id)?.active).toBe(false);

    // The area must belong to the city in the path.
    const lahore = await getCity('lahore');
    expect((await api.call(staff, 'PATCH', `/api/v1/admin/locations/cities/${lahore.id}/areas/${created.id}`, { active: true })).statusCode).toBe(404);
    expect((await api.call(staff, 'PATCH', `/api/v1/admin/locations/cities/${city.id}/areas/${created.id}`, {})).statusCode).toBe(400);
  });
});
