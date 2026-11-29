/**
 * Store library (src/modules/suppliers/products.ts) through the admin store API: the former supplier product
 * scenarios ported to /api/v1/admin/store/products (house store, staff actor), plus the library-level rules
 * that do not depend on the HTTP layer (strict photo ownership for any non-house store).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { createOwnProduct } from '../../src/modules/suppliers/products';
import { createProductSchema } from '../../src/modules/suppliers/schemas';
import { buildTestApp, createHouse, createProduct, createSupplier, getCategory, getSubcategory, getUnit, resetDb } from '../helpers';
import { Api, createStaff } from '../admin/helpers';
import { createMediaRow } from '../orders/helpers';

const STORE = '/api/v1/admin/store/products';

describe('store products (library)', () => {
  let app: FastifyInstance;
  let api: Api;
  let staff: User;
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
    house = await createHouse();
    staff = await createStaff(['CATALOG']);
  });

  async function productBody(photoOwner: User, overrides: Record<string, unknown> = {}) {
    const category = await getCategory('pavers-hard-landscaping');
    const subcategory = await getSubcategory('pavers-hard-landscaping', 'interlocking-pavers');
    const unit = await getUnit('PER_SQ_FT');
    const image = await createMediaRow(photoOwner.id, 'PRODUCT_IMAGE');
    return {
      name: 'Interlocking paver 60 mm',
      categoryId: category.id,
      subcategoryId: subcategory.id,
      unitId: unit.id,
      price: 85,
      minOrderQty: 100,
      stepQty: 10,
      stockQuantity: 2000,
      images: [{ mediaId: image.id }],
      ...overrides,
    };
  }

  it('switching a stocked product to sizes moves its stock to the sizes (recorded) and keeps the "from" price', async () => {
    const product = await api.ok<{ id: string }>(staff, 'POST', STORE, await productBody(staff), 201);
    const sized = await api.ok<{ price: number; stockQuantity: number; hasVariants: boolean }>(staff, 'PATCH', `${STORE}/${product.id}`, {
      variants: [
        { label: '60 mm', price: 85, stockQuantity: 500 },
        { label: '80 mm', price: 110, stockQuantity: 300.5 },
      ],
    });
    expect(sized).toMatchObject({ price: 85, stockQuantity: 800.5, hasVariants: true });
    const notes = (await prisma.inventoryMovement.findMany({ where: { productId: product.id }, orderBy: { createdAt: 'asc' } })).map((row) => [row.delta, row.note]);
    expect(notes).toEqual(
      expect.arrayContaining([
        [2000, 'Opening stock'],
        [-2000, 'Stock is now kept per size'],
        [500, 'Opening stock'],
        [300.5, 'Opening stock'],
      ]),
    );
  });

  it('archived products are read-only until restored (ARCHIVED → INACTIVE)', async () => {
    const product = await createProduct({ supplierId: house.storeId, status: 'ARCHIVED' });
    expect((await api.call(staff, 'PATCH', `${STORE}/${product.id}`, { price: 5 })).statusCode).toBe(409);
    expect((await api.call(staff, 'POST', `${STORE}/${product.id}/stock`, { delta: 5 })).statusCode).toBe(409);
    expect(await api.ok(staff, 'POST', `${STORE}/${product.id}/status`, { status: 'INACTIVE' })).toMatchObject({ status: 'INACTIVE' });
    expect(await api.ok(staff, 'PATCH', `${STORE}/${product.id}`, { price: 5 })).toMatchObject({ price: 5 });
  });

  it('for a non-house store the library keeps the strict rule: only the actor\'s own photos', async () => {
    const { user, supplier } = await createSupplier();
    const colleague = await createStaff(['CATALOG']);
    const req = { ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
    const foreignPhoto = createProductSchema.parse(await productBody(colleague));
    await expect(createOwnProduct(supplier, user.id, foreignPhoto, req)).rejects.toMatchObject({ statusCode: 400 });
    const ownPhoto = createProductSchema.parse(await productBody(user, { name: 'Own photo paver' }));
    const created = await createOwnProduct(supplier, user.id, ownPhoto, req);
    expect(created).toMatchObject({ status: 'DRAFT', price: 85 });
    expect(await prisma.auditLog.count({ where: { entityId: created.id, action: 'product.create' } })).toBe(1);
  });
});
