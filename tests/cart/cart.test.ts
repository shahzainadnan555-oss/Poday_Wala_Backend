import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { authHeaders, buildTestApp, createProduct, createSupplier, createUser, getArea, getCity, resetDb } from '../helpers';
import { createAddress } from '../orders/helpers';

type CartBody = {
  groups: Array<{
    supplier: { id: string };
    subtotal: number;
    deliveryFee: number | null;
    total: number;
    canCheckout: boolean;
    delivery: { coverage: string; fee: number | null } | null;
    items: Array<{ id: string; productId: string; quantity: number; requestedQuantity: number; state: string; included: boolean; lineTotal: number; deliveryCharge: number }>;
  }>;
  issues: Array<{ code: string; severity: string; message: string }>;
  totals: { itemCount: number; includedItemCount: number; subtotal: number; deliveryTotal: number | null; total: number };
  canCheckout: boolean;
  deliverTo: { source: string; cityName: string } | null;
};

describe('cart', () => {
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
    customer = await createUser({ phoneVerified: true, citySlug: null });
  });

  async function add(productId: string, quantity: number, query = '') {
    return app.inject({ method: 'POST', url: `/api/v1/cart/items${query}`, headers: await authHeaders(customer), payload: { productId, quantity } });
  }
  async function getCart(query = ''): Promise<CartBody> {
    const response = await app.inject({ method: 'GET', url: `/api/v1/cart${query}`, headers: await authHeaders(customer) });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  }

  it('validates min / step / max / decimals / stock and merges repeated adds', async () => {
    const tiles = await createProduct({ unitCode: 'PER_SQ_FT', price: 180, minOrderQty: 40, stepQty: 4, maxOrderQty: 400, stockQuantity: 300 });
    const plants = await createProduct({ unitCode: 'PER_PLANT', price: 350, minOrderQty: 1, stepQty: 1, stockQuantity: 10 });

    const cases: Array<[string, number, number, string]> = [
      [tiles.id, 20, 400, 'The minimum order is 40 sq ft.'],
      [tiles.id, 42, 400, 'Order in steps of 4 sq ft (40, 44, 48 …).'],
      [tiles.id, 404, 400, 'The maximum per order is 400 sq ft.'],
      [tiles.id, 304, 409, 'Only 300 sq ft can be ordered right now.'],
      [plants.id, 1.5, 400, 'This product is sold per plant. Use whole numbers.'],
      [tiles.id, 40.0001, 400, 'Use at most 3 decimal places.'],
    ];
    for (const [productId, quantity, status, message] of cases) {
      const response = await add(productId, quantity);
      expect(response.statusCode, `${quantity}: ${response.body}`).toBe(status);
      expect(response.json().error.message).toBe(message);
    }

    expect((await add(tiles.id, 44)).statusCode).toBe(200);
    const merged = await add(tiles.id, 40);
    expect(merged.statusCode).toBe(200);
    const cart = merged.json() as CartBody;
    expect(cart.groups[0]?.items[0]).toMatchObject({ quantity: 84, requestedQuantity: 84, state: 'OK', included: true, lineTotal: 15_120 });

    const half = await createProduct({ unitCode: 'PER_CUBIC_FT', price: 25, minOrderQty: 0.5, stepQty: 0.5, stockQuantity: 100 });
    const decimal = await add(half.id, 2.5);
    expect(decimal.statusCode, decimal.body).toBe(200);
  });

  it('rejects unavailable products and the supplier own products; PATCH / DELETE only touch the own cart', async () => {
    const { user: supplierUser, supplier } = await createSupplier();
    const own = await createProduct({ supplierId: supplier.id });
    const draft = await createProduct({ status: 'DRAFT' });
    const supplierAdd = await app.inject({ method: 'POST', url: '/api/v1/cart/items', headers: await authHeaders(supplierUser), payload: { productId: own.id, quantity: 1 } });
    expect(supplierAdd.statusCode).toBe(403);
    expect(supplierAdd.json().error.code).toBe('OWN_PRODUCT');
    const unavailable = await add(draft.id, 1);
    expect(unavailable.statusCode).toBe(409);
    expect(unavailable.json().error.code).toBe('PRODUCT_UNAVAILABLE');

    const cart = (await add(own.id, 2)).json() as CartBody;
    const itemId = cart.groups[0]?.items[0]?.id as string;
    const stranger = await createUser();
    const steal = await app.inject({ method: 'PATCH', url: `/api/v1/cart/items/${itemId}`, headers: await authHeaders(stranger), payload: { quantity: 5 } });
    expect(steal.statusCode).toBe(404);
    const remove = await app.inject({ method: 'DELETE', url: `/api/v1/cart/items/${itemId}`, headers: await authHeaders(stranger) });
    expect(remove.statusCode).toBe(404);

    const patched = await app.inject({ method: 'PATCH', url: `/api/v1/cart/items/${itemId}`, headers: await authHeaders(customer), payload: { quantity: 5 } });
    expect(patched.json().groups[0].items[0].quantity).toBe(5);
    const removed = await app.inject({ method: 'DELETE', url: `/api/v1/cart/items/${itemId}`, headers: await authHeaders(customer) });
    expect(removed.json().totals.itemCount).toBe(0);
  });

  it('computes delivery per supplier for the address area (area fee beats city fee, once per supplier + per-line charges)', async () => {
    const { supplier } = await createSupplier({
      deliveryAreas: [
        { citySlug: 'islamabad', deliveryFee: 500, etaDays: 2 },
        { citySlug: 'islamabad', areaSlug: 'f-7', deliveryFee: 300, etaDays: 1 },
      ],
    });
    const a = await createProduct({ supplierId: supplier.id, price: 1000 });
    const b = await createProduct({ supplierId: supplier.id, price: 2000 });
    const perUnit = await createProduct({ supplierId: supplier.id, price: 100 });
    await prisma.product.update({ where: { id: perUnit.id }, data: { deliveryChargeType: 'PER_UNIT', deliveryCharge: 15 } });
    const free = await createProduct({ price: 700 });
    await prisma.product.update({ where: { id: free.id }, data: { deliveryChargeType: 'FREE' } });

    await add(a.id, 1);
    await add(b.id, 2);
    await add(perUnit.id, 3);
    await add(free.id, 1);

    const f7Address = await createAddress(customer.id, 'islamabad', 'f-7');
    const atF7 = await getCart(`?addressId=${f7Address.id}`);
    expect(atF7.deliverTo).toMatchObject({ source: 'ADDRESS', cityName: 'Islamabad' });
    const main = atF7.groups.find((group) => group.supplier.id === supplier.id);
    expect(main).toMatchObject({ subtotal: 5300, deliveryFee: 300 + 45, total: 5645, delivery: { coverage: 'AREA', fee: 300 } });
    const other = atF7.groups.find((group) => group.supplier.id !== supplier.id);
    // The factory supplier of `free` delivers to the whole of Islamabad (fee 500) but the line is FREE.
    expect(other).toMatchObject({ subtotal: 700, deliveryFee: 0 });
    expect(atF7.totals).toMatchObject({ subtotal: 6000, deliveryTotal: 345, total: 6345 });
    expect(atF7.canCheckout).toBe(true);

    const g9 = await getArea('islamabad', 'g-9');
    const islamabad = await getCity('islamabad');
    const atG9 = await getCart(`?cityId=${islamabad.id}&areaId=${g9.id}`);
    expect(atG9.groups.find((group) => group.supplier.id === supplier.id)?.deliveryFee).toBe(500 + 45);

    const noLocation = await getCart();
    // No address in this request: falls back to the default address saved above.
    expect(noLocation.deliverTo?.source).toBe('DEFAULT_ADDRESS');
  });

  it('flags issues: not delivered, below minimum order, adjusted and unavailable lines', async () => {
    const { supplier } = await createSupplier({ deliveryAreas: [{ citySlug: 'rawalpindi', deliveryFee: 900, etaDays: 3, minOrderAmount: 10_000 }] });
    const pavers = await createProduct({ supplierId: supplier.id, price: 1000, stockQuantity: 50 });
    const islamabadOnly = await createProduct({ price: 500 });
    await add(pavers.id, 5);
    await add(islamabadOnly.id, 2);

    const rawalpindi = await getCity('rawalpindi');
    const cart = await getCart(`?cityId=${rawalpindi.id}`);
    const codes = cart.issues.map((issue) => issue.code).sort();
    expect(codes).toEqual(['BELOW_MIN_ORDER', 'NOT_DELIVERABLE']);
    expect(cart.issues.find((issue) => issue.code === 'BELOW_MIN_ORDER')?.message).toContain('Add Rs 5,000 more');
    expect(cart.totals).toMatchObject({ itemCount: 2, includedItemCount: 0, total: 0 });
    expect(cart.canCheckout).toBe(false);

    // Stock drops below the cart quantity → the line is adjusted (still ordered) with a warning.
    await prisma.product.update({ where: { id: pavers.id }, data: { stockQuantity: 12 } });
    await add(pavers.id, 7); // 12 in the cart now
    await prisma.product.update({ where: { id: pavers.id }, data: { stockQuantity: 11 } });
    const adjusted = await getCart(`?cityId=${rawalpindi.id}`);
    const line = adjusted.groups.find((group) => group.supplier.id === supplier.id)?.items[0];
    expect(line).toMatchObject({ requestedQuantity: 12, quantity: 11, state: 'ADJUSTED', included: true, lineTotal: 11_000 });
    expect(adjusted.issues.find((issue) => issue.code === 'ADJUSTED')?.severity).toBe('WARNING');

    await prisma.product.update({ where: { id: pavers.id }, data: { status: 'INACTIVE' } });
    const unavailable = await getCart(`?cityId=${rawalpindi.id}`);
    expect(unavailable.groups.find((group) => group.supplier.id === supplier.id)?.items[0]).toMatchObject({ state: 'UNAVAILABLE', included: false });

    const cleared = await app.inject({ method: 'DELETE', url: '/api/v1/cart', headers: await authHeaders(customer) });
    expect(cleared.json().totals.itemCount).toBe(0);
  });

  it('asks for a location when none is known and 404s for addresses of other users', async () => {
    const product = await createProduct();
    await add(product.id, 1);
    const cart = await getCart();
    expect(cart.deliverTo).toBeNull();
    expect(cart.canCheckout).toBe(false);
    expect(cart.issues.map((issue) => issue.code)).toContain('NO_DELIVERY_LOCATION');
    expect(cart.groups[0]?.deliveryFee).toBeNull();

    const stranger = await createUser();
    const foreignAddress = await createAddress(stranger.id);
    const response = await app.inject({ method: 'GET', url: `/api/v1/cart?addressId=${foreignAddress.id}`, headers: await authHeaders(customer) });
    expect(response.statusCode).toBe(404);
  });
});
