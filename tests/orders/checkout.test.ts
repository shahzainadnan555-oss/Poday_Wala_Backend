import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { authHeaders, buildTestApp, createProduct, createSupplier, createUser, resetDb } from '../helpers';
import { addToCart, checkout, createAddress } from './helpers';

describe('checkout', () => {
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

  it('previews and places an order with server-computed totals, snapshots and stock reservations', async () => {
    const nursery = await createSupplier({ deliveryAreas: [{ citySlug: 'islamabad', deliveryFee: 500, etaDays: 2 }] });
    const pavers = await createSupplier({ deliveryAreas: [{ citySlug: 'islamabad', areaSlug: 'f-7', deliveryFee: 800, etaDays: 3 }] });
    const plant = await createProduct({ supplierId: nursery.supplier.id, unitCode: 'PER_PLANT', price: 350, stockQuantity: 20, name: 'Areca palm' });
    const tile = await createProduct({ supplierId: pavers.supplier.id, unitCode: 'PER_SQ_FT', price: 180, minOrderQty: 40, stepQty: 0.5, stockQuantity: 500, name: 'Porcelain tile' });
    const sand = await createProduct({ supplierId: pavers.supplier.id, price: 18_000, stockQuantity: 5, name: 'Sand truckload' });
    await prisma.product.update({ where: { id: sand.id }, data: { deliveryChargeType: 'FIXED_PER_LINE', deliveryCharge: 1500 } });
    await addToCart(app, customer, plant.id, 4);
    await addToCart(app, customer, tile.id, 60.5);
    await addToCart(app, customer, sand.id, 1);
    const address = await createAddress(customer.id, 'islamabad', 'f-7');

    const preview = await app.inject({ method: 'POST', url: '/api/v1/orders/checkout/preview', headers: await authHeaders(customer), payload: { addressId: address.id, discountCode: 'welcome10' } });
    expect(preview.statusCode, preview.body).toBe(200);
    const p = preview.json();
    // tile: 180 × 60.5 = 10,890; sand: 18,000 + 1,500 per line; plant: 350 × 4 = 1,400
    expect(p.totals).toEqual({ itemCount: 3, subtotal: 1400 + 10_890 + 18_000, deliveryTotal: 500 + 800 + 1500, discountTotal: 0, total: 30_290 + 2800 });
    expect(p.discount).toMatchObject({ code: 'WELCOME10', status: 'INVALID', amount: 0, message: 'This code is not valid.' });
    expect(p.canCheckout).toBe(true);
    expect(p.requiresPhoneVerification).toBe(false);
    expect(p.paymentWindowMinutes).toBe(30);
    expect(p.paymentNote).not.toMatch(/\bcash\b|cash on delivery|COD/i);

    const result = await checkout(app, customer, address.id, { notes: 'Gate 2', expectedTotal: 33_090 });
    expect(result.payment).toMatchObject({ purpose: 'ORDER', referenceId: result.orderGroup.id, amount: 33_090 });
    expect(result.orderGroup).toMatchObject({ status: 'AWAITING_PAYMENT', subtotal: 30_290, deliveryTotal: 2800, total: 33_090 });
    expect(result.orderGroup.ref).toMatch(/^PW-CHK-[0-9A-Z]{6}$/);
    expect(result.orderGroup.orders).toHaveLength(2);

    const orders = await prisma.order.findMany({ where: { groupId: result.orderGroup.id }, include: { items: true, statusEvents: true } });
    const paverOrder = orders.find((order) => order.supplierId === pavers.supplier.id);
    expect(paverOrder).toMatchObject({ subtotal: 28_890, deliveryFee: 2300, total: 31_190, status: 'AWAITING_PAYMENT', commissionRateBps: 10_000, commissionAmount: 31_190 }); // single-vendor: all of it is Poday Wala sales revenue
    expect(paverOrder?.ref).toMatch(/^PW-ORD-/);
    expect(paverOrder?.items.find((item) => item.productId === tile.id)).toMatchObject({ productName: 'Porcelain tile', unitLabel: 'sq ft', unitPrice: 180, quantity: 60.5, lineTotal: 10_890, commissionRateBps: 10_000 });
    expect(paverOrder?.items.find((item) => item.productId === sand.id)?.deliveryCharge).toBe(1500);
    expect(paverOrder?.statusEvents).toMatchObject([{ fromStatus: null, toStatus: 'AWAITING_PAYMENT' }]);

    const group = await prisma.orderGroup.findUniqueOrThrow({ where: { id: result.orderGroup.id } });
    expect(group.expiresAt!.getTime() - group.createdAt.getTime()).toBeGreaterThan(29 * 60_000);
    expect(group.addressSnapshot).toMatchObject({ addressId: address.id, cityName: 'Islamabad', areaName: 'F-7', line1: 'House 7, Street 3' });
    expect(group.notes).toBe('Gate 2');

    expect((await prisma.product.findUniqueOrThrow({ where: { id: tile.id } })).stockQuantity).toBe(439.5);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: plant.id } })).stockQuantity).toBe(16);
    const reservation = await prisma.inventoryMovement.findFirstOrThrow({ where: { productId: tile.id, reason: 'ORDER_RESERVED' } });
    expect(reservation).toMatchObject({ delta: -60.5, balanceAfter: 439.5, refType: 'Order', refId: paverOrder?.id });

    const cart = await app.inject({ method: 'GET', url: '/api/v1/cart', headers: await authHeaders(customer) });
    expect(cart.json().totals.itemCount).toBe(0);
  });

  it('requires a verified phone, an address of the customer in an active city and a non-empty cart', async () => {
    const product = await createProduct();
    const unverified = await createUser({ phoneVerified: false });
    const address = await createAddress(unverified.id);
    const blocked = await app.inject({ method: 'POST', url: '/api/v1/orders/checkout', headers: await authHeaders(unverified), payload: { addressId: address.id } });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe('PHONE_VERIFICATION_REQUIRED');

    const foreign = await createAddress((await createUser()).id);
    await addToCart(app, customer, product.id, 1);
    const notMine = await app.inject({ method: 'POST', url: '/api/v1/orders/checkout', headers: await authHeaders(customer), payload: { addressId: foreign.id } });
    expect(notMine.statusCode).toBe(404);

    await prisma.city.update({ where: { slug: 'lahore' }, data: { status: 'COMING_SOON' } }); // every city is open in the seed
    const lahoreAddress = await prisma.address.create({
      data: { userId: customer.id, contactName: 'C', contactPhone: '+923001112233', line1: 'Street 1', cityId: (await prisma.city.findUniqueOrThrow({ where: { slug: 'lahore' } })).id },
    });
    const lahore = await app.inject({ method: 'POST', url: '/api/v1/orders/checkout', headers: await authHeaders(customer), payload: { addressId: lahoreAddress.id } });
    expect(lahore.statusCode).toBe(400);
    expect(lahore.json().error.code).toBe('CITY_NOT_SERVED');

    const empty = await createUser({ phoneVerified: true });
    const emptyAddress = await createAddress(empty.id);
    const nothing = await app.inject({ method: 'POST', url: '/api/v1/orders/checkout', headers: await authHeaders(empty), payload: { addressId: emptyAddress.id } });
    expect(nothing.statusCode).toBe(409);
    expect(nothing.json().error.code).toBe('CART_EMPTY');
  });

  it('orders only deliverable lines, keeps the rest in the cart, and refuses when nothing can be ordered', async () => {
    const islamabadSupplier = await createSupplier();
    const pindiSupplier = await createSupplier({ citySlug: 'rawalpindi', deliveryAreas: [{ citySlug: 'rawalpindi', deliveryFee: 700 }] });
    const ok = await createProduct({ supplierId: islamabadSupplier.supplier.id, price: 1000 });
    const notDelivered = await createProduct({ supplierId: pindiSupplier.supplier.id, price: 2000 });
    await addToCart(app, customer, ok.id, 1);
    await addToCart(app, customer, notDelivered.id, 1);
    const address = await createAddress(customer.id);

    const result = await checkout(app, customer, address.id);
    expect(result.orderGroup.orders).toHaveLength(1);
    expect(result.excludedItems).toMatchObject([{ productId: notDelivered.id, state: 'NOT_DELIVERABLE' }]);
    const cart = await app.inject({ method: 'GET', url: `/api/v1/cart?addressId=${address.id}`, headers: await authHeaders(customer) });
    expect(cart.json().totals.itemCount).toBe(1);

    const refused = await app.inject({ method: 'POST', url: '/api/v1/orders/checkout', headers: await authHeaders(customer), payload: { addressId: address.id } });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe('NOTHING_TO_CHECKOUT');
  });

  it('answers 409 CHECKOUT_CHANGED when the total no longer matches the preview', async () => {
    const product = await createProduct({ price: 1000 });
    await addToCart(app, customer, product.id, 2);
    const address = await createAddress(customer.id);
    await prisma.product.update({ where: { id: product.id }, data: { price: 1100 } });
    const response = await app.inject({ method: 'POST', url: '/api/v1/orders/checkout', headers: await authHeaders(customer), payload: { addressId: address.id, expectedTotal: 2500 } });
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatchObject({ code: 'CHECKOUT_CHANGED', details: { total: 2700, expectedTotal: 2500 } });
    expect(await prisma.orderGroup.count()).toBe(0);
  });

  it('is idempotent with Idempotency-Key (same response, one order; a reused key with another body is refused)', async () => {
    const product = await createProduct({ price: 1000, stockQuantity: 10 });
    await addToCart(app, customer, product.id, 2);
    const address = await createAddress(customer.id);
    const key = randomUUID();
    const headers = { ...(await authHeaders(customer)), 'idempotency-key': key };

    const [first, second] = await Promise.all([
      app.inject({ method: 'POST', url: '/api/v1/orders/checkout', headers, payload: { addressId: address.id } }),
      app.inject({ method: 'POST', url: '/api/v1/orders/checkout', headers, payload: { addressId: address.id } }),
    ]);
    expect(first.statusCode, first.body).toBe(201);
    expect(second.statusCode, second.body).toBe(201);
    expect(second.json().orderGroup.id).toBe(first.json().orderGroup.id);
    const third = await app.inject({ method: 'POST', url: '/api/v1/orders/checkout', headers, payload: { addressId: address.id } });
    expect(third.statusCode).toBe(201);
    expect(third.headers['idempotent-replayed']).toBe('true');
    expect(third.json().orderGroup.id).toBe(first.json().orderGroup.id);
    expect(await prisma.orderGroup.count()).toBe(1);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity).toBe(8);

    const reused = await app.inject({ method: 'POST', url: '/api/v1/orders/checkout', headers, payload: { addressId: address.id, notes: 'different' } });
    expect(reused.statusCode).toBe(409);
    expect(reused.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');

    const badKey = await app.inject({ method: 'POST', url: '/api/v1/orders/checkout', headers: { ...headers, 'idempotency-key': 'not-a-uuid' }, payload: { addressId: address.id } });
    expect(badKey.statusCode).toBe(400);
  });

  it('never oversells: two concurrent checkouts for the last unit → exactly one succeeds', async () => {
    const product = await createProduct({ price: 5000, stockQuantity: 1 });
    const buyers = [customer, await createUser({ phoneVerified: true })];
    const addresses: Array<{ id: string }> = [];
    for (const buyer of buyers) {
      await addToCart(app, buyer, product.id, 1);
      addresses.push(await createAddress(buyer.id));
    }
    const responses = await Promise.all(
      buyers.map(async (buyer, index) =>
        app.inject({ method: 'POST', url: '/api/v1/orders/checkout', headers: await authHeaders(buyer), payload: { addressId: addresses[index]?.id } }),
      ),
    );
    const statuses = responses.map((response) => response.statusCode).sort();
    expect(statuses).toEqual([201, 409]);
    const failed = responses.find((response) => response.statusCode === 409);
    expect(['OUT_OF_STOCK', 'NOTHING_TO_CHECKOUT']).toContain(failed?.json().error.code);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity).toBe(0);
    expect(await prisma.orderGroup.count()).toBe(1);
  });

  it('limits unpaid checkouts per customer', async () => {
    const product = await createProduct({ price: 100, stockQuantity: 100 });
    const address = await createAddress(customer.id);
    for (let i = 0; i < 3; i += 1) {
      await addToCart(app, customer, product.id, 1);
      await checkout(app, customer, address.id);
    }
    await addToCart(app, customer, product.id, 1);
    const fourth = await app.inject({ method: 'POST', url: '/api/v1/orders/checkout', headers: await authHeaders(customer), payload: { addressId: address.id } });
    expect(fourth.statusCode).toBe(409);
    expect(fourth.json().error.code).toBe('TOO_MANY_UNPAID_ORDERS');
  });
});
