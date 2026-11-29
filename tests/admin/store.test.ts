/**
 * Admin store products (docs/api/admin.md §3): CRUD on the house store, filters, quote-only items, area units
 * with decimal quantities, permissions and audit rows.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { setSetting } from '../../src/lib/settings';
import { buildTestApp, createProduct, createSupplier, createUser, getCategory, getSubcategory, getUnit, resetDb } from '../helpers';
import { createHouse } from '../helpers/factories';
import { createAddress, createMediaRow } from '../orders/helpers';
import { Api, createStaff, uploadMedia } from './helpers';

type Json = Record<string, unknown>;

describe('admin store products', () => {
  let app: FastifyInstance;
  let api: Api;
  let house: Awaited<ReturnType<typeof createHouse>>;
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
    house = await createHouse();
    catalog = await createStaff(['CATALOG']);
  });

  async function paverBody(photoOwner: User, overrides: Json = {}): Promise<Json> {
    const category = await getCategory('pavers-hard-landscaping');
    const subcategory = await getSubcategory('pavers-hard-landscaping', 'interlocking-pavers');
    const unit = await getUnit('PER_SQ_FT');
    const image = await createMediaRow(photoOwner.id, 'PRODUCT_IMAGE');
    return {
      name: 'Interlocking paver 60 mm',
      description: 'Machine-pressed grey pavers.',
      categoryId: category.id,
      subcategoryId: subcategory.id,
      unitId: unit.id,
      price: 85,
      compareAtPrice: 95,
      minOrderQty: 100,
      stepQty: 0.5,
      maxOrderQty: 5000,
      stockQuantity: 2000,
      leadTimeDays: 3,
      specs: [{ key: 'Thickness', value: '60 mm' }],
      images: [{ mediaId: image.id, alt: 'Grey paver' }],
      ...overrides,
    };
  }

  it('creates a DRAFT product in the house store with opening stock, lists it and audits it', async () => {
    const product = await api.ok<Json & { id: string }>(catalog, 'POST', '/api/v1/admin/store/products', await paverBody(catalog), 201);
    expect(product).toMatchObject({
      status: 'DRAFT',
      slug: 'interlocking-paver-60-mm',
      price: 85,
      discountPercent: 11,
      stockQuantity: 2000,
      leadTimeDays: 3,
      quoteOnly: false,
      priceLabel: null,
      unit: { code: 'PER_SQ_FT', allowsDecimals: true },
      quantity: { min: 100, step: 0.5, max: 5000, maxPurchasable: 2000 },
      activation: { canRequestActive: true, resultingStatus: 'ACTIVE', problems: [] },
      specs: [{ key: 'Thickness', value: '60 mm' }],
    });
    const row = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(row.supplierId).toBe(house.storeId);
    const movements = await prisma.inventoryMovement.findMany({ where: { productId: product.id } });
    expect(movements).toMatchObject([{ delta: 2000, reason: 'RESTOCK', balanceAfter: 2000, actorUserId: catalog.id, refType: 'Staff' }]);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: product.id, action: 'admin.store.product.create' } });
    expect(audit.actorUserId).toBe(catalog.id);

    const list = await api.ok<{ total: number; items: Json[] }>(catalog, 'GET', '/api/v1/admin/store/products?status=DRAFT&q=paver');
    expect(list).toMatchObject({ total: 1, items: [{ id: product.id, photoCount: 1, variantCount: 0, status: 'DRAFT' }] });
    const detail = await api.ok(catalog, 'GET', `/api/v1/admin/store/products/${product.id}`);
    expect(detail).toMatchObject({ id: product.id, images: [{ alt: 'Grey paver' }] });
  });

  it('publishes directly (status ACTIVE on create or via /status) - no review step - and follows the status rules', async () => {
    const live = await api.ok<Json & { id: string }>(catalog, 'POST', '/api/v1/admin/store/products', await paverBody(catalog, { status: 'ACTIVE' }), 201);
    expect(live.status).toBe('ACTIVE');

    // Staff may publish without a photo (the noPhoto filter and dashboard show such products).
    const draft = await api.ok<Json & { id: string }>(catalog, 'POST', '/api/v1/admin/store/products', await paverBody(catalog, { name: 'Second paver', images: [] }), 201);
    const published = await api.ok(catalog, 'POST', `/api/v1/admin/store/products/${draft.id}/status`, { status: 'ACTIVE' });
    expect(published).toMatchObject({ status: 'ACTIVE' });
    expect(await prisma.auditLog.count({ where: { entityId: draft.id, action: 'admin.store.product.status' } })).toBe(1);

    expect(await api.ok(catalog, 'POST', `/api/v1/admin/store/products/${draft.id}/status`, { status: 'ACTIVE' })).toMatchObject({ status: 'ACTIVE' }); // no-op
    expect(await api.ok(catalog, 'POST', `/api/v1/admin/store/products/${draft.id}/status`, { status: 'INACTIVE' })).toMatchObject({ status: 'INACTIVE' });
    expect(await api.ok(catalog, 'POST', `/api/v1/admin/store/products/${draft.id}/status`, { status: 'DRAFT' })).toMatchObject({ status: 'DRAFT' });
    expect(await api.ok(catalog, 'POST', `/api/v1/admin/store/products/${draft.id}/status`, { status: 'ARCHIVED' })).toMatchObject({ status: 'ARCHIVED' });
    const invalid = await api.call(catalog, 'POST', `/api/v1/admin/store/products/${draft.id}/status`, { status: 'ACTIVE' });
    expect(invalid.statusCode).toBe(409);
    expect(invalid.json().error.code).toBe('INVALID_TRANSITION');
    const editArchived = await api.call(catalog, 'PATCH', `/api/v1/admin/store/products/${draft.id}`, { price: 10 });
    expect(editArchived.statusCode).toBe(409);
    const bad = await api.call(catalog, 'POST', `/api/v1/admin/store/products/${draft.id}/status`, { status: 'PENDING_REVIEW' });
    expect(bad.statusCode).toBe(400);

    // Legacy moderation states can still be published by staff.
    const rejected = await createProduct({ supplierId: house.storeId, status: 'REJECTED' });
    expect(await api.ok(catalog, 'POST', `/api/v1/admin/store/products/${rejected.id}/status`, { status: 'ACTIVE' })).toMatchObject({ status: 'ACTIVE' });
  });

  it('validates catalog references, quantity rules, prices and delivery charges (400 with field errors)', async () => {
    const otherCategorySub = await getSubcategory('plants-soft-landscaping', 'indoor-plants');
    const pieceUnit = await getUnit('PER_PIECE');
    const cases: Array<[Json, string]> = [
      [{ name: 'ab' }, 'name'],
      [{ categoryId: 'not-a-uuid' }, 'categoryId'],
      [{ subcategoryId: otherCategorySub.id }, 'subcategoryId'],
      [{ compareAtPrice: 80 }, 'compareAtPrice'],
      [{ price: 0 }, 'price'],
      [{ price: undefined }, 'price'],
      [{ maxOrderQty: 50 }, 'maxOrderQty'],
      [{ unitId: pieceUnit.id, minOrderQty: 1.5, stepQty: 1, maxOrderQty: null, stockQuantity: 10 }, 'minOrderQty'],
      [{ minOrderQty: 1.2345 }, 'minOrderQty'],
      [{ deliveryChargeType: 'FIXED_PER_LINE', deliveryCharge: 0 }, 'deliveryCharge'],
      [{ status: 'PENDING_REVIEW' }, 'status'],
    ];
    for (const [overrides, field] of cases) {
      const body = await paverBody(catalog, overrides);
      if ('price' in overrides && overrides.price === undefined) delete body.price;
      const response = await api.call(catalog, 'POST', '/api/v1/admin/store/products', body);
      expect(response.statusCode, `${field}: ${response.body}`).toBe(400);
      expect(response.json().error.details.fields[field], field).toBeDefined();
    }
    expect(await prisma.product.count()).toBe(0);
  });

  it('updates products (partial), audits price changes and accepts imageMediaIds', async () => {
    const product = await api.ok<Json & { id: string }>(catalog, 'POST', '/api/v1/admin/store/products', await paverBody(catalog, { status: 'ACTIVE' }), 201);
    const photo = await createMediaRow(catalog.id, 'PRODUCT_IMAGE');
    const updated = await api.ok(catalog, 'PATCH', `/api/v1/admin/store/products/${product.id}`, {
      price: 90,
      compareAtPrice: null,
      name: 'Interlocking paver 60 mm (grey)',
      leadTimeDays: 5,
      imageMediaIds: [photo.id],
    });
    expect(updated).toMatchObject({ price: 90, compareAtPrice: null, slug: 'interlocking-paver-60-mm-grey', leadTimeDays: 5, images: [{ mediaId: photo.id }] });
    const audits = await prisma.auditLog.findMany({ where: { entityId: product.id, action: 'admin.store.product.price.update' } });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.before).toMatchObject({ price: 85, compareAtPrice: 95 });
    expect(audits[0]?.after).toMatchObject({ price: 90, compareAtPrice: null });
    expect(await prisma.auditLog.count({ where: { entityId: product.id, action: 'admin.store.product.update' } })).toBe(1);

    const invalid = await api.call(catalog, 'PATCH', `/api/v1/admin/store/products/${product.id}`, { minOrderQty: -1 });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.details.fields.minOrderQty).toBeDefined();
  });

  it('lets one CATALOG staff member attach a photo uploaded by another, but not photos of non-staff or the wrong kind', async () => {
    const colleague = await createStaff(['CATALOG']);
    const superAdmin = await createStaff(['SUPER_ADMIN']);
    const fromColleague = await uploadMedia(app, colleague, 'PRODUCT_IMAGE');
    const fromSuper = await createMediaRow(superAdmin.id, 'PRODUCT_IMAGE');
    const created = await api.ok<Json & { id: string; images: Array<{ mediaId: string }> }>(
      catalog,
      'POST',
      '/api/v1/admin/store/products',
      await paverBody(catalog, { images: [{ mediaId: fromColleague }, { mediaId: fromSuper.id }] }),
      201,
    );
    expect(created.images.map((image) => image.mediaId)).toEqual([fromColleague, fromSuper.id]);

    const customer = await createUser();
    const ordersStaff = await createStaff(['ORDERS']);
    for (const media of [
      await createMediaRow(customer.id, 'PRODUCT_IMAGE'),
      await createMediaRow(ordersStaff.id, 'PRODUCT_IMAGE'),
      await createMediaRow(colleague.id, 'AVATAR'),
    ]) {
      const response = await api.call(catalog, 'POST', '/api/v1/admin/store/products', await paverBody(catalog, { name: `Paver ${media.id.slice(-4)}`, images: [{ mediaId: media.id }] }));
      expect(response.statusCode, response.body).toBe(400);
      expect(response.json().error.details.fields.images).toBeDefined();
    }

    // Photos already on the product stay usable even when the uploader is not staff (e.g. the plant import).
    const imported = await createProduct({ supplierId: house.storeId });
    const houseMedia = await createMediaRow(house.userId, 'PRODUCT_IMAGE');
    await prisma.productImage.create({ data: { productId: imported.id, mediaId: houseMedia.id } });
    const reordered = await api.ok(catalog, 'PATCH', `/api/v1/admin/store/products/${imported.id}`, { images: [{ mediaId: fromColleague }, { mediaId: houseMedia.id }] });
    expect((reordered as { images: Array<{ mediaId: string }> }).images.map((image) => image.mediaId)).toEqual([fromColleague, houseMedia.id]);
  });

  it('changes stock with { set } / { delta } (decimals for area units), records movements and audits', async () => {
    const product = await api.ok<Json & { id: string }>(catalog, 'POST', '/api/v1/admin/store/products', await paverBody(catalog), 201);
    const set = await api.ok(catalog, 'POST', `/api/v1/admin/store/products/${product.id}/stock`, { set: 1500.5, note: 'Stock count' });
    expect(set).toMatchObject({ movement: { delta: -499.5, balanceAfter: 1500.5, reason: 'ADJUSTMENT', note: 'Stock count' }, product: { stockQuantity: 1500.5 } });
    const restock = await api.ok(catalog, 'POST', `/api/v1/admin/store/products/${product.id}/stock`, { delta: 499.5 });
    expect(restock).toMatchObject({ movement: { delta: 499.5, reason: 'RESTOCK', note: 'Stock received' }, product: { stockQuantity: 2000 } });
    expect(await prisma.auditLog.count({ where: { entityId: product.id, action: 'admin.store.product.stock' } })).toBe(2);

    for (const payload of [{ delta: -2500 }, { delta: 1, set: 1 }, {}, { delta: 0 }, { set: -1 }]) {
      const response = await api.call(catalog, 'POST', `/api/v1/admin/store/products/${product.id}/stock`, payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const plant = await createProduct({ supplierId: house.storeId, unitCode: 'PER_PLANT' });
    const fractional = await api.call(catalog, 'POST', `/api/v1/admin/store/products/${plant.id}/stock`, { set: 2.5 });
    expect(fractional.statusCode).toBe(400);

    const history = await api.ok<{ total: number; items: Json[] }>(catalog, 'GET', `/api/v1/admin/store/products/${product.id}/inventory`);
    expect(history.total).toBe(3);
    expect(history.items[0]).toMatchObject({ delta: 499.5 });
  });

  it('filters by status, q, category, section (incl. its sub-sections), lowStock, noPhoto and quoteOnly', async () => {
    const plants = await getCategory('plants-soft-landscaping');
    const flowering = await prisma.subcategory.create({ data: { categoryId: plants.id, slug: 'test-flowering', name: 'Test flowering', kind: 'PRODUCT' } });
    const roses = await prisma.subcategory.create({ data: { categoryId: plants.id, slug: 'test-roses', name: 'Test roses', kind: 'PRODUCT', parentId: flowering.id } });
    const inSection = await createProduct({ supplierId: house.storeId, name: 'Marigold', stockQuantity: 50 });
    await prisma.product.update({ where: { id: inSection.id }, data: { subcategoryId: flowering.id } });
    const inSubSection = await createProduct({ supplierId: house.storeId, name: 'Red rose', stockQuantity: 3 });
    await prisma.product.update({ where: { id: inSubSection.id }, data: { subcategoryId: roses.id } });
    const untrackedLow = await createProduct({ supplierId: house.storeId, name: 'Rose food', stockQuantity: 0, trackInventory: false });
    const paver = await createProduct({ supplierId: house.storeId, name: 'Paver', categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', stockQuantity: 5 });
    await prisma.productImage.create({ data: { productId: paver.id, mediaId: (await createMediaRow(catalog.id, 'PRODUCT_IMAGE')).id } });
    await prisma.product.update({ where: { id: paver.id }, data: { quoteOnly: true } });
    const archived = await createProduct({ supplierId: house.storeId, name: 'Old rose', status: 'ARCHIVED' });
    const otherStore = await createProduct({ name: 'Rose of another store' });

    const ids = async (query: string) => (await api.ok<{ items: Array<{ id: string }> }>(catalog, 'GET', `/api/v1/admin/store/products${query}`)).items.map((item) => item.id).sort();

    expect(await ids('')).toEqual([inSection.id, inSubSection.id, untrackedLow.id, paver.id].sort());
    expect(await ids('?q=rose')).toEqual([inSubSection.id, untrackedLow.id].sort());
    expect(await ids('?status=ARCHIVED')).toEqual([archived.id]);
    expect(await ids(`?subcategoryId=${flowering.id}`)).toEqual([inSection.id, inSubSection.id].sort());
    expect(await ids(`?subcategoryId=${roses.id}`)).toEqual([inSubSection.id]);
    expect(await ids(`?categoryId=${plants.id}`)).toEqual([inSection.id, inSubSection.id, untrackedLow.id].sort());
    // lowStock = tracked && stock <= store.lowStockThreshold (default 5).
    expect(await ids('?lowStock=true')).toEqual([inSubSection.id, paver.id].sort());
    await setSetting('store.lowStockThreshold', 3, catalog.id);
    expect(await ids('?lowStock=true')).toEqual([inSubSection.id]);
    expect(await ids('?noPhoto=true')).toEqual([inSection.id, inSubSection.id, untrackedLow.id].sort());
    expect(await ids('?quoteOnly=true')).toEqual([paver.id]);
    expect((await ids('')).includes(otherStore.id)).toBe(false);

    const sorted = await api.ok<{ items: Array<{ name: string }> }>(catalog, 'GET', '/api/v1/admin/store/products?sort=name&pageSize=2');
    expect(sorted.items.map((item) => item.name)).toEqual(['Marigold', 'Paver']);
    const bad = await api.call(catalog, 'GET', '/api/v1/admin/store/products?lowStock=maybe&sort=random');
    expect(bad.statusCode).toBe(400);
  });

  it('quote-only items: price may be 0 or omitted, they publish, show "Price on quotation" and the cart refuses them', async () => {
    const product = await api.ok<Json & { id: string }>(
      catalog,
      'POST',
      '/api/v1/admin/store/products',
      await paverBody(catalog, { name: 'Custom stone carving', price: undefined, compareAtPrice: undefined, quoteOnly: true, trackInventory: false, stockQuantity: 0, status: 'ACTIVE' }),
      201,
    );
    expect(product).toMatchObject({ quoteOnly: true, priceLabel: 'Get quote on WhatsApp', price: 0, status: 'ACTIVE', activation: { problems: [] } });
    const zero = await api.ok<Json & { id: string }>(catalog, 'POST', '/api/v1/admin/store/products', await paverBody(catalog, { name: 'Boulder feature', price: 0, compareAtPrice: null, quoteOnly: true }), 201);
    expect(zero).toMatchObject({ quoteOnly: true, price: 0 });
    // Turning quote-only off needs a real price.
    const noPrice = await api.call(catalog, 'PATCH', `/api/v1/admin/store/products/${zero.id}`, { quoteOnly: false });
    expect(noPrice.statusCode).toBe(400);
    expect(noPrice.json().error.details.fields.price).toBeDefined();

    const detail = await app.inject({ method: 'GET', url: `/api/v1/products/${product.id}` });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({ quoteOnly: true, priceLabel: 'Get quote on WhatsApp', purchasable: false, availability: { code: 'QUOTE_ONLY' } });

    const customer = await createUser({ phoneVerified: true });
    const added = await api.call(customer, 'POST', '/api/v1/cart/items', { productId: product.id, quantity: 100 });
    expect(added.statusCode, added.body).toBe(409);
    expect(added.json().error).toMatchObject({ code: 'PRODUCT_QUOTE_ONLY', message: 'This item is priced on quotation. Request a quote instead.' });

    // A line added before the item became quote-only is an issue at checkout preview and is left out.
    const normal = await api.ok<Json & { id: string }>(catalog, 'POST', '/api/v1/admin/store/products', await paverBody(catalog, { name: 'Grey paver', status: 'ACTIVE' }), 201);
    await api.ok(customer, 'POST', '/api/v1/cart/items', { productId: normal.id, quantity: 100 });
    await api.ok(catalog, 'PATCH', `/api/v1/admin/store/products/${normal.id}`, { quoteOnly: true });
    const address = await createAddress(customer.id);
    const preview = await api.call(customer, 'POST', '/api/v1/orders/checkout/preview', { addressId: address.id });
    const body = preview.json();
    const issues = (body.issues ?? body.error?.details?.issues ?? []) as Array<{ code: string; message: string }>;
    expect(issues.find((issue) => issue.code === 'QUOTE_ONLY')?.message, preview.body).toContain('priced on quotation');
    const cart = await api.ok<{ canCheckout: boolean; groups: Array<{ items: Array<{ state: string; included: boolean; product: { quoteOnly: boolean } }> }> }>(customer, 'GET', '/api/v1/cart');
    expect(cart.canCheckout).toBe(false);
    expect(cart.groups[0]?.items[0]).toMatchObject({ state: 'UNAVAILABLE', included: false, product: { quoteOnly: true } });
  });

  it('sells per sq ft with decimal quantities (PER_SQ_FT / PER_RUNNING_FT units)', async () => {
    const product = await api.ok<Json & { id: string }>(catalog, 'POST', '/api/v1/admin/store/products', await paverBody(catalog, { status: 'ACTIVE', minOrderQty: 10, stepQty: 0.5, maxOrderQty: null }), 201);
    const customer = await createUser({ phoneVerified: true });
    const cart = await api.ok<{ groups: Array<{ items: Array<{ quantity: number; lineTotal: number }> }> }>(customer, 'POST', '/api/v1/cart/items', { productId: product.id, quantity: 12.5 });
    expect(cart.groups[0]?.items[0]).toMatchObject({ quantity: 12.5, lineTotal: Math.round(12.5 * 85) });
    const offGrid = await api.call(customer, 'POST', '/api/v1/cart/items', { productId: product.id, quantity: 0.3 });
    expect(offGrid.statusCode).toBe(400);

    const runningFt = await getUnit('PER_RUNNING_FT');
    const edging = await api.ok(catalog, 'POST', '/api/v1/admin/store/products', await paverBody(catalog, { name: 'Kerb stone edging', unitId: runningFt.id, minOrderQty: 2.5, stepQty: 0.25, maxOrderQty: null, stockQuantity: 100.75 }), 201);
    expect(edging).toMatchObject({ unit: { code: 'PER_RUNNING_FT', allowsDecimals: true }, stockQuantity: 100.75, quantity: { min: 2.5, step: 0.25 } });
  });

  it('only shows and edits house store products (404 for other stores)', async () => {
    const { supplier } = await createSupplier();
    const foreign = await createProduct({ supplierId: supplier.id });
    for (const [method, url, payload] of [
      ['GET', `/api/v1/admin/store/products/${foreign.id}`, undefined],
      ['PATCH', `/api/v1/admin/store/products/${foreign.id}`, { price: 1 }],
      ['POST', `/api/v1/admin/store/products/${foreign.id}/status`, { status: 'INACTIVE' }],
      ['POST', `/api/v1/admin/store/products/${foreign.id}/stock`, { set: 0 }],
      ['GET', `/api/v1/admin/store/products/${foreign.id}/inventory`, undefined],
    ] as const) {
      expect((await api.call(catalog, method, url, payload)).statusCode, `${method} ${url}`).toBe(404);
    }
    expect(await prisma.product.findUniqueOrThrow({ where: { id: foreign.id } })).toMatchObject({ price: foreign.price, status: 'ACTIVE' });
  });

  it('every endpoint: 401 without a session, 403 without CATALOG and for FIELD_TEAM-only staff; SUPER_ADMIN allowed', async () => {
    const product = await createProduct({ supplierId: house.storeId });
    const ordersStaff = await createStaff(['ORDERS', 'SETTINGS', 'PROJECTS']);
    const crew = await createStaff(['FIELD_TEAM']);
    const customer = await createUser();
    const body = await paverBody(catalog);
    const endpoints = [
      ['GET', '/api/v1/admin/store/products', undefined],
      ['POST', '/api/v1/admin/store/products', body],
      ['GET', `/api/v1/admin/store/products/${product.id}`, undefined],
      ['PATCH', `/api/v1/admin/store/products/${product.id}`, { price: 1200 }],
      ['POST', `/api/v1/admin/store/products/${product.id}/status`, { status: 'INACTIVE' }],
      ['POST', `/api/v1/admin/store/products/${product.id}/stock`, { delta: 1 }],
      ['GET', `/api/v1/admin/store/products/${product.id}/inventory`, undefined],
    ] as const;
    for (const [method, url, payload] of endpoints) {
      expect((await api.call(null, method, url, payload)).statusCode, `anon ${method} ${url}`).toBe(401);
      for (const user of [ordersStaff, crew, customer]) {
        expect((await api.call(user, method, url, payload)).statusCode, `${user.adminPermissions.join(',')} ${method} ${url}`).toBe(403);
      }
    }
    expect(await prisma.product.count()).toBe(1);
    const superAdmin = await createStaff(['SUPER_ADMIN']);
    expect((await api.call(superAdmin, 'GET', '/api/v1/admin/store/products')).statusCode).toBe(200);
  });
});
