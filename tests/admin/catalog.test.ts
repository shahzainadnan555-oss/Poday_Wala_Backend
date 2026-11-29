/**
 * Admin catalog (docs/api/admin.md §3 product views, §4 sections / categories / units, §5 services):
 * sections and sub-sections (parentId, icon), units, services, product deactivate / feature, removed routes.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { buildTestApp, createProduct, createUser, getCategory, resetDb } from '../helpers';
import { createHouse } from '../helpers/factories';
import { Api, createStaff } from './helpers';

type Section = { id: string; parentId: string | null; icon: string | null; level: number; slug: string; name: string };

describe('admin catalog', () => {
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

  it('creates plant sections and sub-sections (parentId, icon), lists, edits, reorders and deletes them', async () => {
    const plants = await getCategory('plants-soft-landscaping');
    const pavers = await getCategory('pavers-hard-landscaping');
    const section = await api.ok<Section>(catalog, 'POST', '/api/v1/admin/catalog/subcategories', { categoryId: plants.id, name: 'Test flowering shrubs', kind: 'PRODUCT', icon: 'flower-2' }, 201);
    expect(section).toMatchObject({ slug: 'test-flowering-shrubs', parentId: null, icon: 'flower-2', level: 2 });
    const sub = await api.ok<Section>(catalog, 'POST', '/api/v1/admin/catalog/subcategories', { categoryId: plants.id, parentId: section.id, name: 'Test hibiscus', kind: 'PRODUCT' }, 201);
    expect(sub).toMatchObject({ parentId: section.id, level: 3, icon: null });
    expect(await prisma.auditLog.count({ where: { action: 'admin.catalog.subcategory.create' } })).toBe(2);

    // Only 3 levels; parent must be in the same category; a section with sub-sections cannot become one.
    const deeper = await api.call(catalog, 'POST', '/api/v1/admin/catalog/subcategories', { categoryId: plants.id, parentId: sub.id, name: 'Too deep', kind: 'PRODUCT' });
    expect(deeper.statusCode).toBe(400);
    expect(deeper.json().error.details.fields.parentId).toBeDefined();
    const crossCategory = await api.call(catalog, 'POST', '/api/v1/admin/catalog/subcategories', { categoryId: pavers.id, parentId: section.id, name: 'Wrong', kind: 'PRODUCT' });
    expect(crossCategory.statusCode).toBe(400);
    const other = await api.ok<Section>(catalog, 'POST', '/api/v1/admin/catalog/subcategories', { categoryId: plants.id, name: 'Test climbers', kind: 'PRODUCT' }, 201);
    const sectionUnder = await api.call(catalog, 'PATCH', `/api/v1/admin/catalog/subcategories/${section.id}`, { parentId: other.id });
    expect(sectionUnder.statusCode).toBe(400);
    const self = await api.call(catalog, 'PATCH', `/api/v1/admin/catalog/subcategories/${other.id}`, { parentId: other.id });
    expect(self.statusCode).toBe(400);
    const badIcon = await api.call(catalog, 'POST', '/api/v1/admin/catalog/subcategories', { categoryId: plants.id, name: 'Bad icon', kind: 'PRODUCT', icon: 'Not An Icon!' });
    expect(badIcon.statusCode).toBe(400);
    const duplicate = await api.call(catalog, 'POST', '/api/v1/admin/catalog/subcategories', { categoryId: plants.id, name: 'Test flowering shrubs', kind: 'PRODUCT' });
    expect(duplicate.statusCode).toBe(409);

    // Move the sub-section to another section and change its icon.
    const moved = await api.ok<Section>(catalog, 'PATCH', `/api/v1/admin/catalog/subcategories/${sub.id}`, { parentId: other.id, icon: 'sprout' });
    expect(moved).toMatchObject({ parentId: other.id, icon: 'sprout' });
    expect(await prisma.auditLog.count({ where: { action: 'admin.catalog.subcategory.update', entityId: sub.id } })).toBe(1);

    const children = await api.ok<{ items: Section[] }>(catalog, 'GET', `/api/v1/admin/catalog/subcategories?parentId=${other.id}`);
    expect(children.items.map((item) => item.id)).toEqual([sub.id]);
    const topLevel = await api.ok<{ items: Section[] }>(catalog, 'GET', `/api/v1/admin/catalog/subcategories?categoryId=${plants.id}&parentId=none`);
    expect(topLevel.items.every((item) => item.parentId === null)).toBe(true);
    expect(topLevel.items.map((item) => item.id)).toEqual(expect.arrayContaining([section.id, other.id]));

    // A section in use (has sub-sections) cannot be deleted; an empty one can.
    expect((await api.call(catalog, 'DELETE', `/api/v1/admin/catalog/subcategories/${other.id}`)).statusCode).toBe(409);
    expect((await api.call(catalog, 'DELETE', `/api/v1/admin/catalog/subcategories/${sub.id}`)).statusCode).toBe(204);
    expect(await prisma.auditLog.count({ where: { action: 'admin.catalog.subcategory.delete', entityId: sub.id } })).toBe(1);

    const order = (await prisma.subcategory.findMany({ where: { categoryId: plants.id }, orderBy: { sortOrder: 'asc' }, select: { id: true } })).map((row) => row.id).reverse();
    expect(await api.ok(catalog, 'POST', '/api/v1/admin/catalog/subcategories/reorder', { categoryId: plants.id, ids: order })).toEqual({ ok: true });
  });

  it('manages units incl. area / length units, categories and services', async () => {
    const units = await api.ok<{ items: Array<{ code: string; dimension: string }> }>(catalog, 'GET', '/api/v1/admin/catalog/units');
    expect(units.items.map((unit) => unit.code)).toEqual(expect.arrayContaining(['PER_SQ_FT', 'PER_SQ_M', 'PER_RUNNING_FT']));
    const ton = await api.ok<{ id: string; code: string }>(catalog, 'POST', '/api/v1/admin/catalog/units', { code: 'per_ton', label: 'Per ton', shortLabel: 'ton', dimension: 'WEIGHT' }, 201);
    expect(ton.code).toBe('PER_TON');
    expect((await api.call(catalog, 'POST', '/api/v1/admin/catalog/units', { code: 'TON', label: 'x', shortLabel: 'x', dimension: 'WEIGHT' })).statusCode).toBe(400);
    expect(await api.ok(catalog, 'PATCH', `/api/v1/admin/catalog/units/${ton.id}`, { label: 'Per metric ton' })).toMatchObject({ label: 'Per metric ton' });
    expect((await api.call(catalog, 'DELETE', `/api/v1/admin/catalog/units/${ton.id}`)).statusCode).toBe(204);
    expect(await prisma.auditLog.count({ where: { entityType: 'Unit' } })).toBe(3);

    const categories = await api.ok<{ items: Array<{ id: string; slug: string }> }>(catalog, 'GET', '/api/v1/admin/catalog/categories');
    expect(categories.items.length).toBeGreaterThanOrEqual(8);
    const pavers = categories.items.find((item) => item.slug === 'pavers-hard-landscaping') as { id: string };
    expect(await api.ok(catalog, 'PATCH', `/api/v1/admin/catalog/categories/${pavers.id}`, { shortName: 'Pavers' })).toMatchObject({ shortName: 'Pavers' });

    const service = await api.ok<{ id: string; slug: string }>(catalog, 'POST', '/api/v1/admin/catalog/services', { categoryId: pavers.id, name: 'Stamped concrete', description: 'Patterned concrete.' }, 201);
    expect(service.slug).toBe('stamped-concrete');
    expect(await api.ok(catalog, 'PATCH', `/api/v1/admin/catalog/services/${service.id}`, { active: false })).toMatchObject({ active: false });
    const list = await api.ok<{ total: number }>(catalog, 'GET', `/api/v1/admin/catalog/services?categoryId=${pavers.id}&q=stamped`);
    expect(list.total).toBe(1);
    expect((await api.call(catalog, 'POST', '/api/v1/admin/catalog/services', { categoryId: pavers.id })).statusCode).toBe(400);
    expect((await api.call(catalog, 'DELETE', `/api/v1/admin/catalog/services/${service.id}`)).statusCode).toBe(204);
  });

  it('product views, deactivate and feature (no approve / reject)', async () => {
    const product = await createProduct({ supplierId: house.storeId, name: 'Areca palm' });
    const list = await api.ok<{ items: Array<{ id: string; quoteOnly: boolean }> }>(catalog, 'GET', '/api/v1/admin/catalog/products?q=areca');
    expect(list.items).toMatchObject([{ id: product.id, quoteOnly: false }]);
    expect(await api.ok(catalog, 'GET', `/api/v1/admin/catalog/products/${product.id}`)).toMatchObject({ id: product.id });

    const until = new Date(Date.now() + 7 * 24 * 3_600_000).toISOString();
    expect(await api.ok(catalog, 'POST', `/api/v1/admin/catalog/products/${product.id}/feature`, { until })).toMatchObject({ isFeatured: true });
    expect(await api.ok(catalog, 'POST', `/api/v1/admin/catalog/products/${product.id}/deactivate`, { reason: 'Damaged batch' })).toMatchObject({ status: 'INACTIVE', isFeatured: false });
    expect(await prisma.auditLog.count({ where: { entityId: product.id, action: { in: ['admin.product.feature', 'admin.product.deactivate'] } } })).toBe(2);
    expect((await api.call(catalog, 'POST', `/api/v1/admin/catalog/products/${product.id}/deactivate`, {})).statusCode).toBe(400);
    // The house store user receives no "seller" notice.
    expect(await prisma.notification.count({ where: { userId: house.userId } })).toBe(0);

    for (const [method, url] of [
      ['POST', `/api/v1/admin/catalog/products/${product.id}/approve`],
      ['POST', `/api/v1/admin/catalog/products/${product.id}/reject`],
      ['GET', '/api/v1/admin/catalog/professionals'],
      ['GET', '/api/v1/admin/catalog/suppliers'],
      ['POST', `/api/v1/admin/catalog/suppliers/${house.storeId}/feature`],
      ['POST', `/api/v1/admin/catalog/suppliers/${house.storeId}/suspend`],
      ['POST', `/api/v1/admin/catalog/professionals/${house.teamProfileId}/reactivate`],
    ] as const) {
      expect((await api.call(catalog, method, url, method === 'POST' ? { reason: 'Testing removed route' } : undefined)).statusCode, `${method} ${url}`).toBe(404);
    }
    expect((await prisma.user.findUniqueOrThrow({ where: { id: house.userId } })).status).toBe('ACTIVE');
  });

  it('every endpoint: 401 without a session, 403 without CATALOG and for FIELD_TEAM-only staff', async () => {
    const plants = await getCategory('plants-soft-landscaping');
    const product = await createProduct({ supplierId: house.storeId });
    const others = [await createStaff(['ORDERS', 'SETTINGS', 'PROJECTS']), await createStaff(['FIELD_TEAM']), await createUser()];
    const endpoints = [
      ['GET', '/api/v1/admin/catalog/categories', undefined],
      ['GET', '/api/v1/admin/catalog/subcategories', undefined],
      ['POST', '/api/v1/admin/catalog/subcategories', { categoryId: plants.id, name: 'Nope', kind: 'PRODUCT' }],
      ['GET', '/api/v1/admin/catalog/units', undefined],
      ['POST', '/api/v1/admin/catalog/units', { code: 'PER_TON', label: 'Per ton', shortLabel: 'ton', dimension: 'WEIGHT' }],
      ['GET', '/api/v1/admin/catalog/services', undefined],
      ['POST', `/api/v1/admin/catalog/products/${product.id}/deactivate`, { reason: 'No reason at all' }],
    ] as const;
    for (const [method, url, payload] of endpoints) {
      expect((await api.call(null, method, url, payload)).statusCode, `anon ${method} ${url}`).toBe(401);
      for (const user of others) expect((await api.call(user, method, url, payload)).statusCode, `${method} ${url}`).toBe(403);
    }
    // Product views and featuring also admit MARKETING.
    const marketing = await createStaff(['MARKETING']);
    expect((await api.call(marketing, 'GET', '/api/v1/admin/catalog/products')).statusCode).toBe(200);
    expect((await api.call(marketing, 'GET', '/api/v1/admin/catalog/units')).statusCode).toBe(403);
  });
});
