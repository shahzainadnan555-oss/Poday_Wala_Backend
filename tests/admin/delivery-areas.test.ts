/**
 * Admin delivery fees by city (docs/api/admin.md §12): GET/PUT /store/delivery-areas on the house store,
 * permission ORDERS or SETTINGS.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { buildTestApp, createProduct, createUser, getArea, getCity, resetDb } from '../helpers';
import { createHouse } from '../helpers/factories';
import { createAddress } from '../orders/helpers';
import { Api, createStaff } from './helpers';

type AreaRow = { id: string; cityId: string; cityName: string; areaId: string | null; areaName: string | null; deliveryFee: number; minOrderAmount: number | null; etaDays: number };

describe('admin delivery areas', () => {
  let app: FastifyInstance;
  let api: Api;
  let house: Awaited<ReturnType<typeof createHouse>>;

  beforeAll(async () => {
    app = await buildTestApp();
    api = new Api(app);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
    house = await createHouse({ deliveryAreas: [{ citySlug: 'islamabad', deliveryFee: 500, etaDays: 2 }] });
  });

  it('lists and replaces the house delivery fee table (ORDERS or SETTINGS), audits it and checkout uses the new fee', async () => {
    const orders = await createStaff(['ORDERS']);
    const settings = await createStaff(['SETTINGS']);
    const islamabad = await getCity('islamabad');
    const rawalpindi = await getCity('rawalpindi');
    const f7 = await getArea('islamabad', 'f-7');

    const before = await api.ok<AreaRow[]>(orders, 'GET', '/api/v1/admin/store/delivery-areas');
    expect(before).toEqual([{ id: expect.any(String), cityId: islamabad.id, cityName: 'Islamabad', areaId: null, areaName: null, deliveryFee: 500, minOrderAmount: null, etaDays: 2 }]);

    const replaced = await api.ok<AreaRow[]>(settings, 'PUT', '/api/v1/admin/store/delivery-areas', {
      areas: [
        { cityId: islamabad.id, deliveryFee: 350, etaDays: 1 },
        { cityId: islamabad.id, areaId: f7.id, deliveryFee: 200, minOrderAmount: 2000, etaDays: 1 },
        { cityId: rawalpindi.id, areaId: null, deliveryFee: 600, etaDays: 3 },
      ],
    });
    expect(replaced.map((row) => [row.cityName, row.areaName, row.deliveryFee, row.minOrderAmount, row.etaDays])).toEqual([
      ['Islamabad', null, 350, null, 1],
      ['Islamabad', 'F-7', 200, 2000, 1],
      ['Rawalpindi', null, 600, null, 3],
    ]);
    expect(await prisma.supplierDeliveryArea.count({ where: { supplierId: house.storeId } })).toBe(3);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'admin.store.delivery_areas.replace' } });
    expect(audit).toMatchObject({ actorUserId: settings.id, entityId: house.storeId });
    expect(await api.ok<AreaRow[]>(orders, 'GET', '/api/v1/admin/store/delivery-areas')).toHaveLength(3);

    // Checkout preview uses the new fee (F-7 address → area row 200).
    const product = await createProduct({ supplierId: house.storeId, price: 1500 });
    const customer = await createUser({ phoneVerified: true });
    await api.ok(customer, 'POST', '/api/v1/cart/items', { productId: product.id, quantity: 2 });
    const address = await createAddress(customer.id, 'islamabad', 'f-7');
    const preview = await api.ok<{ totals?: { deliveryTotal?: number }; groups?: Array<{ deliveryFee: number }> } & Record<string, unknown>>(customer, 'POST', '/api/v1/orders/checkout/preview', {
      addressId: address.id,
    });
    expect(JSON.stringify(preview)).toContain('"deliveryFee":200');
  });

  it('validates the table (400 with field errors) and leaves it unchanged', async () => {
    const orders = await createStaff(['ORDERS']);
    const islamabad = await getCity('islamabad');
    const saddar = await getArea('rawalpindi', 'saddar');
    const cases: Array<[unknown, string]> = [
      [{ areas: [{ cityId: islamabad.id, deliveryFee: -1, etaDays: 1 }] }, 'areas.0.deliveryFee'],
      [{ areas: [{ cityId: islamabad.id, deliveryFee: 100, etaDays: 1.5 }] }, 'areas.0.etaDays'],
      [{ areas: [{ cityId: 'nope', deliveryFee: 100, etaDays: 1 }] }, 'areas.0.cityId'],
      [{ areas: [{ cityId: islamabad.id, areaId: saddar.id, deliveryFee: 100, etaDays: 1 }] }, 'areas.0.areaId'],
      [
        {
          areas: [
            { cityId: islamabad.id, deliveryFee: 100, etaDays: 1 },
            { cityId: islamabad.id, deliveryFee: 200, etaDays: 1 },
          ],
        },
        'areas.1',
      ],
      [{}, 'areas'],
    ];
    for (const [payload, field] of cases) {
      const response = await api.call(orders, 'PUT', '/api/v1/admin/store/delivery-areas', payload);
      expect(response.statusCode, `${field}: ${response.body}`).toBe(400);
      expect(response.json().error.details.fields[field], field).toBeDefined();
    }
    const rows = await prisma.supplierDeliveryArea.findMany({ where: { supplierId: house.storeId } });
    expect(rows).toMatchObject([{ deliveryFee: 500, etaDays: 2 }]);
  });

  it('401 without a session, 403 for other permissions and FIELD_TEAM-only staff; SUPER_ADMIN allowed', async () => {
    const islamabad = await getCity('islamabad');
    const payload = { areas: [{ cityId: islamabad.id, deliveryFee: 1, etaDays: 1 }] };
    const others = [await createStaff(['CATALOG', 'FINANCE', 'PROJECTS']), await createStaff(['FIELD_TEAM']), await createUser()];
    for (const [method, body] of [
      ['GET', undefined],
      ['PUT', payload],
    ] as const) {
      expect((await api.call(null, method, '/api/v1/admin/store/delivery-areas', body)).statusCode).toBe(401);
      for (const user of others) expect((await api.call(user, method, '/api/v1/admin/store/delivery-areas', body)).statusCode).toBe(403);
    }
    expect(await prisma.supplierDeliveryArea.findMany({ where: { supplierId: house.storeId } })).toMatchObject([{ deliveryFee: 500 }]);
    const superAdmin = await createStaff(['SUPER_ADMIN']);
    expect((await api.call(superAdmin, 'PUT', '/api/v1/admin/store/delivery-areas', payload)).statusCode).toBe(200);
  });
});
