/**
 * GET /api/v1/catalog/products - purchasability, filters, sorting and search. Single-vendor: no sponsored
 * placement (sponsored listing rows are ignored, isSponsored is always false) and no supplierId filter.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { buildTestApp, createProduct, createSupplier, createUser, getCategory, getCity, getSubcategory, resetDb } from '../helpers';
import { addProductImage, createSponsoredListing, days } from './factories';

interface ProductCard {
  id: string;
  name: string;
  price: number;
  inStock: boolean;
  isSponsored: boolean;
  isFeatured: boolean;
  isDemo: boolean;
  discountPercent: number | null;
  compareAtPrice: number | null;
  imageUrl: string | null;
  unitLabel: string;
  supplier: { id: string; name: string; verified: boolean };
}
interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

let app: FastifyInstance;

async function list(query = ''): Promise<Page<ProductCard>> {
  const res = await app.inject({ method: 'GET', url: `/api/v1/catalog/products${query ? `?${query}` : ''}` });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<Page<ProductCard>>();
}

const ids = (page: Page<ProductCard>): string[] => page.items.map((item) => item.id);

beforeAll(async () => {
  app = await buildTestApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  await resetDb();
});

describe('purchasability', () => {
  it('lists only ACTIVE products of approved, active suppliers with stock', async () => {
    const { supplier } = await createSupplier();
    const visible = await createProduct({ supplierId: supplier.id, name: 'Visible plant' });
    await createProduct({ supplierId: supplier.id, status: 'DRAFT' });
    await createProduct({ supplierId: supplier.id, status: 'PENDING_REVIEW' });
    await createProduct({ supplierId: supplier.id, status: 'INACTIVE' });
    await createProduct({ supplierId: supplier.id, status: 'REJECTED' });
    await createProduct({ supplierId: supplier.id, status: 'ARCHIVED' });
    // tracked inventory below the minimum order quantity → not purchasable
    await createProduct({ supplierId: supplier.id, stockQuantity: 4, minOrderQty: 5 });

    const { supplier: pending } = await createSupplier({ verificationStatus: 'PENDING' });
    await createProduct({ supplierId: pending.id });
    const { supplier: rejected } = await createSupplier({ verificationStatus: 'REJECTED' });
    await createProduct({ supplierId: rejected.id });
    const { supplier: suspended } = await createSupplier({ user: { status: 'SUSPENDED' } });
    await createProduct({ supplierId: suspended.id });
    const { supplier: deleted } = await createSupplier({ user: { status: 'DELETED' } });
    await createProduct({ supplierId: deleted.id });

    const page = await list();
    expect(ids(page)).toEqual([visible.id]);
    expect(page.total).toBe(1);
    expect(page.items[0]?.supplier.verified).toBe(true);
  });

  it('hides products of an inactive category', async () => {
    const product = await createProduct();
    await prisma.category.update({ where: { id: product.categoryId }, data: { active: false } });
    expect((await list()).total).toBe(0);
  });

  it('keeps non-tracked products purchasable but hides them with inStock=true', async () => {
    const tracked = await createProduct({ stockQuantity: 10 });
    const madeToOrder = await createProduct({ trackInventory: false, stockQuantity: 0 });
    const all = await list();
    expect(new Set(ids(all))).toEqual(new Set([tracked.id, madeToOrder.id]));
    expect(all.items.find((item) => item.id === madeToOrder.id)?.inStock).toBe(false);
    expect(all.items.find((item) => item.id === tracked.id)?.inStock).toBe(true);

    const inStock = await list('inStock=true');
    expect(ids(inStock)).toEqual([tracked.id]);
  });

  it('filters by delivery city and area', async () => {
    const islamabad = await getCity('islamabad');
    const rawalpindi = await getCity('rawalpindi');
    const { supplier: isbOnly } = await createSupplier({ deliveryAreas: [{ citySlug: 'islamabad' }] });
    const { supplier: pindiOnly } = await createSupplier({ citySlug: 'rawalpindi', deliveryAreas: [{ citySlug: 'rawalpindi' }] });
    const { supplier: f7Only } = await createSupplier({ deliveryAreas: [{ citySlug: 'islamabad', areaSlug: 'f-7' }] });
    const a = await createProduct({ supplierId: isbOnly.id });
    const b = await createProduct({ supplierId: pindiOnly.id });
    const c = await createProduct({ supplierId: f7Only.id });

    expect(new Set(ids(await list(`cityId=${islamabad.id}`)))).toEqual(new Set([a.id, c.id]));
    expect(ids(await list(`cityId=${rawalpindi.id}`))).toEqual([b.id]);

    const f7 = await prisma.area.findFirstOrThrow({ where: { cityId: islamabad.id, slug: 'f-7' } });
    const g9 = await prisma.area.findFirstOrThrow({ where: { cityId: islamabad.id, slug: 'g-9' } });
    expect(new Set(ids(await list(`areaId=${f7.id}`)))).toEqual(new Set([a.id, c.id]));
    expect(ids(await list(`areaId=${g9.id}`))).toEqual([a.id]);
  });

  it('rejects an unknown city or an area outside the city', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/catalog/products?cityId=01900000-0000-7000-8000-000000000000' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    const rawalpindi = await getCity('rawalpindi');
    const f7 = await prisma.area.findFirstOrThrow({ where: { slug: 'f-7' } });
    const mismatch = await app.inject({ method: 'GET', url: `/api/v1/catalog/products?cityId=${rawalpindi.id}&areaId=${f7.id}` });
    expect(mismatch.statusCode).toBe(400);
    expect(mismatch.json().error.details.fields.areaId).toBeTruthy();
  });
});

describe('filters, sorting and DTO', () => {
  it('filters by category, subcategory and price range (supplierId is ignored); sorts by price', async () => {
    const { supplier } = await createSupplier();
    const cheap = await createProduct({ supplierId: supplier.id, price: 500 });
    const mid = await createProduct({ supplierId: supplier.id, price: 1500 });
    const pricey = await createProduct({ supplierId: supplier.id, price: 9000 });
    const paver = await createProduct({ categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', price: 85 });

    const plants = await getCategory('plants-soft-landscaping');
    expect(new Set(ids(await list(`categoryId=${plants.id}`)))).toEqual(new Set([cheap.id, mid.id, pricey.id]));
    const interlocking = await getSubcategory('pavers-hard-landscaping', 'interlocking-pavers');
    expect(ids(await list(`subcategoryId=${interlocking.id}`))).toEqual([paver.id]);
    expect(new Set(ids(await list(`supplierId=${supplier.id}`)))).toEqual(new Set([cheap.id, mid.id, pricey.id, paver.id]));

    expect(ids(await list('minPrice=400&maxPrice=2000&sort=price_asc'))).toEqual([cheap.id, mid.id]);
    expect(ids(await list('sort=price_desc'))).toEqual([pricey.id, mid.id, cheap.id, paver.id]);
    expect(ids(await list('sort=price_asc'))).toEqual([paver.id, cheap.id, mid.id, pricey.id]);
  });

  it('sorts by rating, newest and popularity', async () => {
    const first = await createProduct();
    const second = await createProduct();
    const third = await createProduct();
    await prisma.product.update({ where: { id: first.id }, data: { ratingAvg: 3.5, ratingCount: 4, soldCount: 50, createdAt: new Date(Date.now() - days(3)) } });
    await prisma.product.update({ where: { id: second.id }, data: { ratingAvg: 4.8, ratingCount: 10, soldCount: 5, createdAt: new Date(Date.now() - days(2)) } });
    await prisma.product.update({ where: { id: third.id }, data: { ratingAvg: 0, ratingCount: 0, soldCount: 0, createdAt: new Date(Date.now() - days(1)) } });

    expect(ids(await list('sort=rating'))).toEqual([second.id, first.id, third.id]);
    expect(ids(await list('sort=newest'))).toEqual([third.id, second.id, first.id]);
    expect(ids(await list('sort=popular'))).toEqual([first.id, second.id, third.id]);
  });

  it('puts featured products first in the default order and flags them', async () => {
    const plain = await createProduct();
    const featured = await createProduct();
    await prisma.product.update({ where: { id: plain.id }, data: { soldCount: 100 } });
    await prisma.product.update({ where: { id: featured.id }, data: { isFeatured: true, featuredUntil: new Date(Date.now() + days(5)) } });
    const expired = await createProduct();
    await prisma.product.update({ where: { id: expired.id }, data: { isFeatured: true, featuredUntil: new Date(Date.now() - days(1)) } });

    const page = await list();
    expect(page.items[0]?.id).toBe(featured.id);
    expect(page.items[0]?.isFeatured).toBe(true);
    expect(page.items.find((item) => item.id === expired.id)?.isFeatured).toBe(false);
    expect(page.items.every((item) => item.isSponsored === false)).toBe(true);
  });

  it('maps the card: discount only for a real compare-at price, public image only, unit label', async () => {
    const { user, supplier } = await createSupplier();
    const discounted = await createProduct({ supplierId: supplier.id, price: 800, compareAtPrice: 1000 });
    const fakeDiscount = await createProduct({ supplierId: supplier.id, price: 800, compareAtPrice: 700, unitCode: 'PER_SQ_FT' });
    const media = await addProductImage(discounted, user.id);
    await addProductImage(fakeDiscount, user.id, 'PRIVATE');

    const page = await list('sort=price_asc');
    const a = page.items.find((item) => item.id === discounted.id);
    const b = page.items.find((item) => item.id === fakeDiscount.id);
    expect(a?.discountPercent).toBe(20);
    expect(a?.compareAtPrice).toBe(1000);
    expect(a?.imageUrl).toContain(media.storageKey);
    expect(b?.discountPercent).toBeNull();
    expect(b?.compareAtPrice).toBeNull();
    expect(b?.imageUrl).toBeNull();
    expect(b?.unitLabel).toBe('Per sq ft');
    expect(JSON.stringify(page)).not.toMatch(/businessPhone|payoutIban|passwordHash|email/);
  });

  it('paginates with total and hasMore', async () => {
    for (let i = 0; i < 5; i += 1) await createProduct({ price: 100 + i });
    const first = await list('pageSize=2&sort=price_asc');
    expect(first.total).toBe(5);
    expect(first.hasMore).toBe(true);
    const third = await list('pageSize=2&page=3&sort=price_asc');
    expect(third.items).toHaveLength(1);
    expect(third.hasMore).toBe(false);
  });

  it('treats empty optional parameters as not given', async () => {
    const product = await createProduct();
    const page = await list('q=&sort=&inStock=&cityId=&areaId=&categoryId=&minPrice=&maxPrice=');
    expect(ids(page)).toEqual([product.id]);
  });

  it('validates query parameters', async () => {
    for (const query of ['minPrice=500&maxPrice=100', 'sort=cheapest', 'categoryId=not-a-uuid', 'q=a', 'pageSize=500', 'minPrice=12.5', 'inStock=maybe']) {
      const res = await app.inject({ method: 'GET', url: `/api/v1/catalog/products?${query}` });
      expect(res.statusCode, query).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });
});

describe('search', () => {
  it('matches every word across name / subcategory / category and ranks name matches first', async () => {
    const exact = await createProduct({ name: 'Rose plant' });
    const inName = await createProduct({ name: 'Grafted desi rose plant in bag' });
    const pavers = await createProduct({ name: 'Grey tuff tile', categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers' });
    await createProduct({ name: 'Ceramic pot' });

    const roses = await list('q=rose%20plant');
    expect(ids(roses)).toEqual([exact.id, inName.id]);

    // "interlocking" only matches the subcategory name; both words must match somewhere
    expect(ids(await list('q=interlocking%20grey'))).toEqual([pavers.id]);
    expect((await list('q=interlocking%20purple')).total).toBe(0);
  });

  it('ranks whole-word and in-category matches above plain substring matches', async () => {
    const spray = await createProduct({ name: 'Neem oil plant spray', categorySlug: 'garden-maintenance', subcategorySlug: null });
    const planter = await createProduct({ name: 'Clay planter' });
    const snake = await createProduct({ name: 'Snake plant' });
    // Snake plant: whole word + subcategory "Indoor plants" + category "Plants" · Clay planter: word start +
    // subcategory + category · spray: whole word only (maintenance category).
    expect(ids(await list('q=plant'))).toEqual([snake.id, planter.id, spray.id]);
  });

  it('never lets LIKE wildcards widen the match', async () => {
    await createProduct({ name: 'Rose plant' });
    expect((await list('q=%25%25')).total).toBe(1); // "%%" → no usable search text → unfiltered list
    // As a pattern "%r%e%" would match "Rose plant"; the wildcard is stripped, so "r e" matches nothing.
    expect((await list('q=r%25e')).total).toBe(0);
  });
});

describe('no sponsored placement (single-vendor)', () => {
  it('ignores live sponsored listings: the chosen order applies, nothing is flagged, pages never repeat', async () => {
    const owner = await createUser({ roles: ['SUPPLIER'] });
    const plants = await getCategory('plants-soft-landscaping');
    const popular = await createProduct({ name: 'Popular lamp plant' });
    await prisma.product.update({ where: { id: popular.id }, data: { soldCount: 500 } });
    const other = await createProduct({ name: 'Other lamp plant' });
    await createSponsoredListing({ ownerUserId: owner.id, targetType: 'PRODUCT', targetId: other.id, placement: 'CATEGORY_TOP', categoryId: plants.id });
    await createSponsoredListing({ ownerUserId: owner.id, targetType: 'PRODUCT', targetId: other.id, placement: 'SEARCH_TOP' });

    const byCategory = await list(`categoryId=${plants.id}`);
    expect(byCategory.items[0]?.id).toBe(popular.id);
    expect(byCategory.items.every((item) => item.isSponsored === false)).toBe(true);
    const search = await list('q=lamp&sort=popular');
    expect(ids(search)).toEqual([popular.id, other.id]);

    for (let i = 0; i < 6; i += 1) await createProduct({ name: `Lamp ${i}`, price: 100 + i });
    const seen: string[] = [];
    for (let page = 1; page <= 3; page += 1) seen.push(...ids(await list(`q=lamp&pageSize=3&page=${page}&sort=price_desc`)));
    expect(seen).toHaveLength(8);
    expect(new Set(seen).size).toBe(8);
  });
});
