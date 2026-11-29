import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { MAX_ADDRESSES_PER_USER } from '../../src/modules/addresses/service';
import { authHeaders, buildTestApp, createUser, getArea, getCity, resetDb } from '../helpers';

const URL = '/api/v1/me/addresses';

describe('/api/v1/me/addresses', () => {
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

  async function validBody(overrides: Record<string, unknown> = {}) {
    const city = await getCity('islamabad');
    const area = await getArea('islamabad', 'f-7');
    return {
      label: 'Home',
      contactName: 'Ayesha Khan',
      contactPhone: '0300 1234567',
      line1: 'House 5, Street 12',
      cityId: city.id,
      areaId: area.id,
      ...overrides,
    };
  }

  async function create(headers: Record<string, string>, overrides: Record<string, unknown> = {}) {
    return app.inject({ method: 'POST', url: URL, headers, payload: await validBody(overrides) });
  }

  it('requires authentication', async () => {
    expect((await app.inject({ method: 'GET', url: URL })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: URL, payload: {} })).statusCode).toBe(401);
  });

  it('creates a Pakistani address: phone normalised to E.164, first address becomes the default', async () => {
    const user = await createUser();
    const headers = await authHeaders(user);
    const res = await create(headers, { postalCode: '44000', lat: 33.7215, lng: 73.0433, notes: 'Gate opens from the service road' });
    expect(res.statusCode).toBe(201);
    const city = await getCity('islamabad');
    expect(res.json()).toMatchObject({
      label: 'Home',
      contactName: 'Ayesha Khan',
      contactPhone: '+923001234567',
      contactPhoneDisplay: '0300 1234567',
      line1: 'House 5, Street 12',
      line2: null,
      cityId: city.id,
      city: { id: city.id, name: 'Islamabad', slug: 'islamabad', status: 'ACTIVE', province: { code: 'ICT' } },
      area: { slug: 'f-7' },
      postalCode: '44000',
      lat: 33.7215,
      lng: 73.0433,
      isDefault: true,
      serviceable: true,
      formatted: expect.stringContaining('Islamabad'),
    });
    expect(await prisma.address.count({ where: { userId: user.id } })).toBe(1);
  });

  it('rejects a city that does not exist, an INACTIVE city and an area from another city', async () => {
    const user = await createUser();
    const headers = await authHeaders(user);

    const unknownCity = await create(headers, { cityId: '0190f0f0-0000-7000-8000-000000000000', areaId: null });
    expect(unknownCity.statusCode).toBe(400);
    expect(unknownCity.json().error).toMatchObject({ code: 'VALIDATION_ERROR', details: { fields: { cityId: expect.any(String) } } });

    const lahore = await getCity('lahore');
    await prisma.city.update({ where: { id: lahore.id }, data: { status: 'INACTIVE' } });
    const inactive = await create(headers, { cityId: lahore.id, areaId: null });
    expect(inactive.statusCode).toBe(400);

    const rawalpindiArea = await getArea('rawalpindi', 'saddar');
    const mismatch = await create(headers, { areaId: rawalpindiArea.id });
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json().error.details.fields.areaId).toBe('This area is not in the selected city.');

    const unknownArea = await create(headers, { areaId: '0190f0f0-0000-7000-8000-000000000001' });
    expect(unknownArea.statusCode).toBe(400);
    expect(await prisma.address.count()).toBe(0);
  });

  it('accepts COMING_SOON cities but marks them not serviceable', async () => {
    const user = await createUser();
    const karachi = await getCity('karachi');
    await prisma.city.update({ where: { id: karachi.id }, data: { status: 'COMING_SOON' } }); // every city is open in the seed
    const res = await create(await authHeaders(user), { cityId: karachi.id, areaId: null });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ city: { status: 'COMING_SOON' }, serviceable: false, area: null });
  });

  it('rejects invalid phones, foreign coordinates, bad postal codes and half coordinates', async () => {
    const user = await createUser();
    const headers = await authHeaders(user);
    for (const contactPhone of ['051 1234567', '+44 7700 900123', '12345', '']) {
      const res = await create(headers, { contactPhone });
      expect(res.statusCode, contactPhone).toBe(400);
      expect(res.json().error.details.fields.contactPhone).toBeDefined();
    }
    const dubai = await create(headers, { lat: 25.2048, lng: 55.2708 });
    expect(dubai.statusCode).toBe(400);
    expect(dubai.json().error.details.fields.lng).toBe('This location is outside Pakistan.');
    const half = await create(headers, { lat: 33.7 });
    expect(half.statusCode).toBe(400);
    expect((await create(headers, { postalCode: '4400' })).statusCode).toBe(400);
    expect((await create(headers, { contactName: '' })).statusCode).toBe(400);
    expect((await create(headers, { line1: 'ab' })).statusCode).toBe(400);
    expect(await prisma.address.count()).toBe(0);
  });

  it('keeps exactly one default: create with isDefault, POST /:id/default, delete promotes another', async () => {
    const user = await createUser();
    const headers = await authHeaders(user);
    const home = (await create(headers)).json();
    const office = (await create(headers, { label: 'Office', isDefault: true })).json();
    const farm = (await create(headers, { label: 'Farmhouse' })).json();
    expect(office.isDefault).toBe(true);
    expect(farm.isDefault).toBe(false);
    expect(await prisma.address.count({ where: { userId: user.id, isDefault: true } })).toBe(1);

    const list = await app.inject({ method: 'GET', url: URL, headers });
    expect(list.json()).toMatchObject({ total: 3, page: 1, pageSize: 20, hasMore: false });
    expect(list.json().items[0].id).toBe(office.id);

    const switched = await app.inject({ method: 'POST', url: `${URL}/${home.id}/default`, headers });
    expect(switched.statusCode).toBe(200);
    expect(switched.json().isDefault).toBe(true);
    expect((await prisma.address.findUniqueOrThrow({ where: { id: office.id } })).isDefault).toBe(false);

    const unset = await app.inject({ method: 'PATCH', url: `${URL}/${home.id}`, headers, payload: { isDefault: false } });
    expect(unset.statusCode).toBe(400);

    await prisma.address.update({ where: { id: farm.id }, data: { notes: 'touched' } });
    const removed = await app.inject({ method: 'DELETE', url: `${URL}/${home.id}`, headers });
    expect(removed.statusCode).toBe(204);
    const remaining = await prisma.address.findMany({ where: { userId: user.id }, orderBy: { label: 'asc' } });
    expect(remaining.map((a) => [a.label, a.isDefault])).toEqual([
      ['Farmhouse', true],
      ['Office', false],
    ]);
  });

  it('serialises concurrent default changes (never two defaults)', async () => {
    const user = await createUser();
    const headers = await authHeaders(user);
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push((await create(headers, { label: `A${i}` })).json().id);
    const results = await Promise.all(ids.map((id) => app.inject({ method: 'POST', url: `${URL}/${id}/default`, headers })));
    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    expect(await prisma.address.count({ where: { userId: user.id, isDefault: true } })).toBe(1);

    const other = await createUser();
    const otherHeaders = await authHeaders(other);
    const created = await Promise.all(Array.from({ length: 4 }, (_, i) => create(otherHeaders, { label: `B${i}` })));
    expect(created.every((r) => r.statusCode === 201)).toBe(true);
    expect(await prisma.address.count({ where: { userId: other.id, isDefault: true } })).toBe(1);
  });

  it('updates fields; a new city without an area clears the old area; validates the area', async () => {
    const user = await createUser();
    const headers = await authHeaders(user);
    const address = (await create(headers, { line2: 'Near the park', postalCode: '44000' })).json();
    const rawalpindi = await getCity('rawalpindi');

    const moved = await app.inject({ method: 'PATCH', url: `${URL}/${address.id}`, headers, payload: { cityId: rawalpindi.id, contactPhone: '+92 333 7654321', line2: '' } });
    expect(moved.statusCode).toBe(200);
    expect(moved.json()).toMatchObject({ cityId: rawalpindi.id, areaId: null, area: null, contactPhone: '+923337654321', line2: null, postalCode: '44000' });

    const wrongArea = await app.inject({ method: 'PATCH', url: `${URL}/${address.id}`, headers, payload: { areaId: (await getArea('islamabad', 'f-7')).id } });
    expect(wrongArea.statusCode).toBe(400);
    const saddar = await getArea('rawalpindi', 'saddar');
    const rightArea = await app.inject({ method: 'PATCH', url: `${URL}/${address.id}`, headers, payload: { areaId: saddar.id, lat: 33.5973, lng: 73.0479 } });
    expect(rightArea.json()).toMatchObject({ areaId: saddar.id, lat: 33.5973, lng: 73.0479 });
    const cleared = await app.inject({ method: 'PATCH', url: `${URL}/${address.id}`, headers, payload: { lat: null, lng: null, postalCode: null } });
    expect(cleared.json()).toMatchObject({ lat: null, lng: null, postalCode: null });
  });

  it('never exposes or changes another user\'s address (404)', async () => {
    const owner = await createUser();
    const intruder = await createUser();
    const address = (await create(await authHeaders(owner))).json();
    const headers = await authHeaders(intruder);
    expect((await app.inject({ method: 'GET', url: `${URL}/${address.id}`, headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PATCH', url: `${URL}/${address.id}`, headers, payload: { label: 'Mine' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `${URL}/${address.id}`, headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `${URL}/${address.id}/default`, headers })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: URL, headers })).json().total).toBe(0);
    expect((await prisma.address.findUniqueOrThrow({ where: { id: address.id } })).label).toBe('Home');
  });

  it(`limits a user to ${MAX_ADDRESSES_PER_USER} addresses`, async () => {
    const user = await createUser();
    const city = await getCity('islamabad');
    await prisma.address.createMany({
      data: Array.from({ length: MAX_ADDRESSES_PER_USER }, (_, i) => ({
        userId: user.id,
        contactName: 'Test',
        contactPhone: '+923001234567',
        line1: `House ${i}`,
        cityId: city.id,
        isDefault: i === 0,
      })),
    });
    const res = await create(await authHeaders(user));
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('CONFLICT');
  });

  it('deleting an address keeps orders/projects that used it (SetNull) ', async () => {
    const user = await createUser({ phoneVerified: true });
    const headers = await authHeaders(user);
    const address = (await create(headers)).json();
    const city = await getCity('islamabad');
    const project = await prisma.project.create({
      data: { ref: 'PW-PRJ-ADDR01', customerId: user.id, title: 'Lawn', cityId: city.id, addressId: address.id, addressText: 'House 5, Street 12' },
    });
    expect((await app.inject({ method: 'DELETE', url: `${URL}/${address.id}`, headers })).statusCode).toBe(204);
    expect(await prisma.project.findUniqueOrThrow({ where: { id: project.id } })).toMatchObject({ addressId: null, addressText: 'House 5, Street 12' });
  });
});
