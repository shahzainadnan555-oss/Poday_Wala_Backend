/**
 * /api/v1/locations - provinces, cities (status filter), areas.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { buildTestApp, getCity, resetDb } from '../helpers';

let app: FastifyInstance;

async function get<T>(url: string): Promise<T> {
  const res = await app.inject({ method: 'GET', url });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<T>();
}

interface City {
  id: string;
  slug: string;
  status: string;
  isPilot: boolean;
  areaCount: number;
  province: { code: string };
}

beforeAll(async () => {
  await resetDb();
  app = await buildTestApp();
});
afterAll(async () => {
  await app.close();
});

describe('locations', () => {
  it('lists provinces with public city counts', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/locations/provinces' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    const body = res.json<{ items: Array<{ code: string; cityCount: number }>; total: number; pageSize: number }>();
    expect(body.total).toBe(7);
    expect(body.pageSize).toBe(100);
    expect(body.items[0]).toMatchObject({ code: 'ICT', cityCount: 1 });
    expect(body.items.find((item) => item.code === 'PB')?.cityCount).toBe(51);
  });

  it('lists ACTIVE pilot cities first, then other ACTIVE, then COMING_SOON; filters by status, province and name', async () => {
    const all = await get<{ items: City[]; total: number }>('/api/v1/locations/cities?pageSize=100');
    // Owner decision 2026-11-25: every main city of Pakistan is open.
    expect(all.total).toBe(96);
    expect(all.items.slice(0, 2).map((city) => city.slug)).toEqual(['islamabad', 'rawalpindi']);
    expect(all.items[0]).toMatchObject({ status: 'ACTIVE', isPilot: true, province: { code: 'ICT' } });
    expect(all.items[0]?.areaCount).toBeGreaterThan(34); // hand-picked areas + every OpenStreetMap locality
    expect(all.items.every((city) => city.status === 'ACTIVE')).toBe(true);
    expect(all.items.slice(2, 5).map((city) => city.slug)).toEqual(['lahore', 'karachi', 'faisalabad']);

    // A city switched to COMING_SOON is listed after the open ones and left out of ?status=ACTIVE.
    await prisma.city.update({ where: { slug: 'karachi' }, data: { status: 'COMING_SOON' } });
    const listed = await get<{ items: City[] }>('/api/v1/locations/cities?pageSize=100');
    expect(listed.items.at(-1)?.slug).toBe('karachi');
    const active = await get<{ items: City[]; total: number }>('/api/v1/locations/cities?status=ACTIVE');
    expect(active.total).toBe(95);
    expect(active.items.some((city) => city.slug === 'karachi')).toBe(false);

    // INACTIVE cities are hidden unless asked for explicitly.
    await prisma.city.update({ where: { slug: 'quetta' }, data: { status: 'INACTIVE' } });
    expect((await get<{ total: number }>('/api/v1/locations/cities')).total).toBe(95);
    const inactive = await get<{ items: City[] }>('/api/v1/locations/cities?status=inactive');
    expect(inactive.items.map((city) => city.slug)).toEqual(['quetta']);

    const punjab = await prisma.province.findUniqueOrThrow({ where: { code: 'PB' } });
    const inPunjab = await get<{ items: City[] }>(`/api/v1/locations/cities?provinceId=${punjab.id}&q=wal`);
    expect(inPunjab.items.map((city) => city.slug)).toEqual([
      'rawalpindi',
      'gujranwala',
      'bahawalnagar',
      'bahawalpur',
      'burewala',
      'chakwal',
      'jaranwala',
      'khanewal',
      'mianwali',
      'narowal',
      'sahiwal',
    ]);

    const bad = await app.inject({ method: 'GET', url: '/api/v1/locations/cities?status=ACTIVE,CLOSED' });
    expect(bad.statusCode).toBe(400);
  });

  it('returns a city by id or slug, 404 when unknown', async () => {
    const islamabad = await getCity('islamabad');
    expect((await get<City>(`/api/v1/locations/cities/${islamabad.id}`)).slug).toBe('islamabad');
    expect((await get<City>('/api/v1/locations/cities/Rawalpindi')).slug).toBe('rawalpindi');
    expect((await app.inject({ method: 'GET', url: '/api/v1/locations/cities/atlantis' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/v1/locations/cities/bad%20slug!' })).statusCode).toBe(400);
  });

  it('lists active areas of a city (paginated, searchable)', async () => {
    const islamabad = await getCity('islamabad');
    const page = await get<{ items: Array<{ slug: string; cityId: string }>; total: number; hasMore: boolean }>(
      `/api/v1/locations/cities/${islamabad.id}/areas?pageSize=5`,
    );
    const total = page.total;
    expect(total).toBeGreaterThan(34);
    expect(page.hasMore).toBe(true);
    expect(page.items.map((area) => area.slug)).toEqual(['e-7', 'e-11', 'f-6', 'f-7', 'f-8']);
    expect(page.items.every((area) => area.cityId === islamabad.id)).toBe(true);

    const bahria = await get<{ items: Array<{ slug: string }> }>('/api/v1/locations/cities/islamabad/areas?q=bahria');
    expect(bahria.items.length).toBeGreaterThanOrEqual(6);

    await prisma.area.update({ where: { cityId_slug: { cityId: islamabad.id, slug: 'e-7' } }, data: { active: false } });
    expect((await get<{ total: number }>('/api/v1/locations/cities/islamabad/areas')).total).toBe(total - 1);
    expect((await get<{ total: number }>('/api/v1/locations/cities/lahore/areas')).total).toBeGreaterThan(26);
    expect((await app.inject({ method: 'GET', url: '/api/v1/locations/cities/atlantis/areas' })).statusCode).toBe(404);
  });
});
