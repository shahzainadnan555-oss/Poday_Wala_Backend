import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { authHeaders, buildTestApp, createProduct, createSupplier, createUser, getArea, getCity, resetDb } from '../helpers';
import { createAddress, createMediaRow } from '../orders/helpers';

describe('GET /api/v1/products/:id', () => {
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

  it('returns a purchasable product with quantity rules, delivery quote and similar products', async () => {
    const { user: supplierUser, supplier } = await createSupplier({
      deliveryAreas: [
        { citySlug: 'islamabad', deliveryFee: 500, etaDays: 2 },
        { citySlug: 'islamabad', areaSlug: 'f-7', deliveryFee: 300, etaDays: 1, minOrderAmount: 5000 },
      ],
    });
    const product = await createProduct({ supplierId: supplier.id, unitCode: 'PER_SQ_FT', categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', price: 85, compareAtPrice: 100, minOrderQty: 100, stepQty: 10, maxOrderQty: 1000, stockQuantity: 455 });
    const image = await createMediaRow(supplierUser.id, 'PRODUCT_IMAGE');
    await prisma.productImage.create({ data: { productId: product.id, mediaId: image.id, alt: 'Paver' } });
    const similar = await createProduct({ categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers' });
    await createProduct({ categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', status: 'DRAFT' });
    const islamabad = await getCity('islamabad');
    const f7 = await getArea('islamabad', 'f-7');

    const anonymous = await app.inject({ method: 'GET', url: `/api/v1/products/${product.id}?cityId=${islamabad.id}` });
    expect(anonymous.statusCode, anonymous.body).toBe(200);
    const body = anonymous.json();
    expect(body).toMatchObject({
      id: product.id,
      purchasable: true,
      price: 85,
      compareAtPrice: 100,
      discountPercent: 15,
      stockStatus: 'IN_STOCK',
      isSponsored: false,
      isDemo: false,
      quantity: { min: 100, step: 10, max: 1000, maxPurchasable: 450, allowsDecimals: true, unitShortLabel: 'sq ft' },
      delivery: { available: true, coverage: 'CITY', fee: 500, etaDays: 2, cityName: 'Islamabad' },
      deliversTo: [{ cityName: 'Islamabad', wholeCity: true, areaCount: 1 }],
      supplier: { id: supplier.id, verified: true },
      viewer: { isAdmin: false, canEdit: false },
      quoteOnly: false,
      priceLabel: null,
      inCart: null,
    });
    expect(body.images[0]).toMatchObject({ mediaId: image.id, alt: 'Paver' });
    expect(body.similar.map((item: { id: string }) => item.id)).toEqual([similar.id]);

    const area = await app.inject({ method: 'GET', url: `/api/v1/products/${product.id}?cityId=${islamabad.id}&areaId=${f7.id}` });
    expect(area.json().delivery).toMatchObject({ coverage: 'AREA', fee: 300, etaDays: 1, minOrderAmount: 5000 });

    const lahore = await getCity('lahore');
    const notDelivered = await app.inject({ method: 'GET', url: `/api/v1/products/${product.id}?cityId=${lahore.id}` });
    expect(notDelivered.json().delivery).toMatchObject({ available: false, coverage: 'NONE' });
    expect(notDelivered.json().delivery.message).toContain('does not deliver to Lahore');
  });

  it('uses the signed-in customer default address and shows what is in the cart', async () => {
    const { supplier } = await createSupplier({ deliveryAreas: [{ citySlug: 'rawalpindi', areaSlug: 'saddar', deliveryFee: 250, etaDays: 1 }] });
    const product = await createProduct({ supplierId: supplier.id });
    const customer = await createUser({ phoneVerified: true });
    await createAddress(customer.id, 'rawalpindi', 'saddar');
    const headers = await authHeaders(customer);
    await app.inject({ method: 'POST', url: '/api/v1/cart/items', headers, payload: { productId: product.id, quantity: 3 } });
    const response = await app.inject({ method: 'GET', url: `/api/v1/products/${product.id}`, headers });
    expect(response.json()).toMatchObject({ delivery: { coverage: 'AREA', fee: 250, areaName: 'Saddar' }, inCart: { quantity: 3 } });

    const rawalpindi = await getCity('rawalpindi');
    const cityOnly = await app.inject({ method: 'GET', url: `/api/v1/products/${product.id}?cityId=${rawalpindi.id}` });
    expect(cityOnly.json().delivery).toMatchObject({ available: false, coverage: 'SOME_AREAS', areas: [{ areaName: 'Saddar', fee: 250 }] });
  });

  it('hides non-purchasable products from customers but not from catalog staff', async () => {
    const { user: owner, supplier } = await createSupplier();
    const draft = await createProduct({ supplierId: supplier.id, status: 'DRAFT' });
    const soldOut = await createProduct({ supplierId: supplier.id, stockQuantity: 0.5, minOrderQty: 1 });
    const customer = await createUser();
    const admin = await createUser({ roles: ['ADMIN'], adminPermissions: ['CATALOG'] });

    const hidden = await app.inject({ method: 'GET', url: `/api/v1/products/${draft.id}`, headers: await authHeaders(customer) });
    expect(hidden.statusCode).toBe(404);
    expect(hidden.json().error.details).toBeUndefined();
    const outOfStock = await app.inject({ method: 'GET', url: `/api/v1/products/${soldOut.id}` });
    expect(outOfStock.statusCode).toBe(404);
    expect(outOfStock.json().error.details).toEqual({ reason: 'OUT_OF_STOCK' });

    // The store's owner account is not staff: it sees what customers see (no isOwner any more).
    const ownerView = await app.inject({ method: 'GET', url: `/api/v1/products/${draft.id}`, headers: await authHeaders(owner) });
    expect(ownerView.statusCode).toBe(404);
    const staffDraft = await app.inject({ method: 'GET', url: `/api/v1/products/${draft.id}`, headers: await authHeaders(admin) });
    expect(staffDraft.statusCode).toBe(200);
    expect(staffDraft.json()).toMatchObject({ purchasable: false, status: 'DRAFT', availability: { code: 'NOT_LISTED' }, viewer: { isAdmin: true, canEdit: true } });
    expect(staffDraft.json().viewer.isOwner).toBeUndefined();
    const adminView = await app.inject({ method: 'GET', url: `/api/v1/products/${soldOut.id}`, headers: await authHeaders(admin) });
    expect(adminView.json()).toMatchObject({ purchasable: false, availability: { code: 'OUT_OF_STOCK' }, viewer: { isAdmin: true, canEdit: true }, quantity: { maxPurchasable: 0 } });
    const superAdmin = await createUser({ roles: ['ADMIN'], adminPermissions: ['SUPER_ADMIN'] });
    const superView = await app.inject({ method: 'GET', url: `/api/v1/products/${draft.id}`, headers: await authHeaders(superAdmin) });
    expect(superView.json().viewer).toEqual({ isAdmin: true, canEdit: true });
    const ordersStaff = await createUser({ roles: ['ADMIN'], adminPermissions: ['ORDERS'] });
    expect((await app.inject({ method: 'GET', url: `/api/v1/products/${draft.id}`, headers: await authHeaders(ordersStaff) })).statusCode).toBe(404);

    // A suspended or unverified supplier makes its products unavailable.
    const live = await createProduct({ supplierId: supplier.id });
    await prisma.user.update({ where: { id: owner.id }, data: { status: 'SUSPENDED' } });
    expect((await app.inject({ method: 'GET', url: `/api/v1/products/${live.id}` })).statusCode).toBe(404);
    await prisma.user.update({ where: { id: owner.id }, data: { status: 'ACTIVE' } });
    await prisma.supplierProfile.update({ where: { id: supplier.id }, data: { verificationStatus: 'PENDING' } });
    expect((await app.inject({ method: 'GET', url: `/api/v1/products/${live.id}` })).statusCode).toBe(404);
  });

  it('shows quote-only items to customers with "Price on quotation" (never purchasable, whatever the stock)', async () => {
    const { supplier } = await createSupplier();
    const product = await createProduct({ supplierId: supplier.id, unitCode: 'PER_SQ_FT', categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', price: 0, stockQuantity: 0 });
    await prisma.product.update({ where: { id: product.id }, data: { quoteOnly: true } });
    const response = await app.inject({ method: 'GET', url: `/api/v1/products/${product.id}` });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      quoteOnly: true,
      priceLabel: 'Get quote on WhatsApp',
      purchasable: false,
      availability: { code: 'QUOTE_ONLY', message: 'This item is priced on quotation. Request a quote instead.' },
      quantity: { maxPurchasable: 0 },
    });
  });

  it('labels sponsored products', async () => {
    const { user, supplier } = await createSupplier();
    const product = await createProduct({ supplierId: supplier.id });
    const now = Date.now();
    await prisma.sponsoredListing.create({
      data: {
        ownerUserId: user.id,
        targetType: 'PRODUCT',
        productId: product.id,
        placement: 'SEARCH_TOP',
        startsAt: new Date(now - 60_000),
        endsAt: new Date(now + 86_400_000),
        price: 1000,
        status: 'ACTIVE',
      },
    });
    const response = await app.inject({ method: 'GET', url: `/api/v1/products/${product.id}` });
    expect(response.json().isSponsored).toBe(true);
  });
});
