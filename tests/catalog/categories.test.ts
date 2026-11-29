/**
 * Categories, subcategories, services and units.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { buildTestApp, createProduct, createProfessional, createSupplier, getCategory, getCity, getUnit, resetDb } from '../helpers';

/** An admin-managed rate card for a service (all cities unless citySlug). */
async function createRateCard(serviceSlug: string, rate: number, options: { citySlug?: string; minCharge?: number; active?: boolean } = {}) {
  const service = await prisma.service.findUniqueOrThrow({ where: { slug: serviceSlug } });
  const unit = await getUnit('PER_SQ_FT');
  const city = options.citySlug ? await getCity(options.citySlug) : null;
  return prisma.rateCard.create({
    data: { key: `${serviceSlug}-${rate}`, label: `${serviceSlug} labour`, serviceId: service.id, cityId: city?.id ?? null, unitId: unit.id, rate, minCharge: options.minCharge ?? null, active: options.active ?? true },
  });
}

let app: FastifyInstance;

async function get<T>(url: string): Promise<T> {
  const res = await app.inject({ method: 'GET', url });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<T>();
}

interface CategoryBody {
  id: string;
  slug: string;
  imageKey: string;
  icon: string;
  counts: { subcategories: number; services: number; products: number; professionals?: number };
  subcategories?: Array<{ slug: string; kind: string; imageKey: string; counts: { products: number; services: number } }>;
}

beforeAll(async () => {
  app = await buildTestApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  await resetDb();
});

describe('categories', () => {
  it('lists the 8 categories in order with subcategories, imageKey and live counts (city-aware)', async () => {
    const { supplier: isbSupplier } = await createSupplier({ deliveryAreas: [{ citySlug: 'islamabad' }] });
    const { supplier: pindiSupplier } = await createSupplier({ citySlug: 'rawalpindi', deliveryAreas: [{ citySlug: 'rawalpindi' }] });
    await createProduct({ supplierId: isbSupplier.id });
    await createProduct({ supplierId: pindiSupplier.id });
    await createProduct({ supplierId: pindiSupplier.id, status: 'DRAFT' });
    await createProfessional({ serviceAreas: [{ citySlug: 'rawalpindi' }] });

    const all = await get<{ items: CategoryBody[]; total: number }>('/api/v1/catalog/categories');
    expect(all.total).toBe(8);
    expect(all.items.map((item) => item.slug)).toEqual([
      'plants-soft-landscaping',
      'pavers-hard-landscaping',
      'outdoor-tiling-flooring',
      'groundwork-leveling',
      'irrigation-water-features',
      'outdoor-structures-decor',
      'garden-maintenance',
      'material-transport-delivery',
    ]);
    const plants = all.items[0];
    expect(plants?.imageKey).toBe('category.plants-soft-landscaping');
    expect(plants?.icon).toBe('sprout');
    // 23 active legacy level-2 rows (5 superseded plant sections hidden) + 8 new plant sections (docs/plant-taxonomy.json).
    expect(plants?.counts).toMatchObject({ subcategories: 31, services: 8, products: 2 });
    // Single-vendor: no professional counts.
    expect(plants?.counts.professionals).toBeUndefined();
    expect(plants?.subcategories).toHaveLength(31);
    const indoor = plants?.subcategories?.find((sub) => sub.slug === 'indoor-plants');
    expect(indoor).toMatchObject({ kind: 'PRODUCT', imageKey: 'feature.indoor-plants', counts: { products: 2, services: 0 } });

    const islamabad = await getCity('islamabad');
    const isb = await get<{ items: CategoryBody[] }>(`/api/v1/catalog/categories?cityId=${islamabad.id}&compact=true`);
    expect(isb.items[0]?.counts).toMatchObject({ products: 1 });
    expect(isb.items[0]?.subcategories).toBeUndefined();
  });

  it('returns a category page with services (indicative price) and featured products - no professionals or suppliers', async () => {
    const pavers = await getCategory('pavers-hard-landscaping');
    const { supplier } = await createSupplier();
    const plain = await createProduct({ supplierId: supplier.id, categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers' });
    const featured = await createProduct({ supplierId: supplier.id, categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'concrete-pavers' });
    await prisma.product.update({ where: { id: featured.id }, data: { isFeatured: true } });
    await createRateCard('paver-installation', 45, { minCharge: 15_000 });

    for (const key of ['pavers-hard-landscaping', pavers.id]) {
      const body = await get<{
        category: CategoryBody;
        services: Array<{ slug: string; imageKey: string; price: unknown }>;
        featuredProducts: Array<{ id: string; isSponsored: boolean }>;
      }>(`/api/v1/catalog/categories/${key}`);
      expect(Object.keys(body).sort()).toEqual(['category', 'featuredProducts', 'services']);
      expect(body.category.slug).toBe('pavers-hard-landscaping');
      expect(body.category.subcategories?.length).toBe(15);
      expect(body.services.find((service) => service.slug === 'paver-installation')).toMatchObject({
        imageKey: 'feature.driveway-pavers',
        price: { rate: 45, unitLabel: 'Per sq ft', minCharge: 15_000, cityScoped: false, label: 'INDICATIVE' },
      });
      expect(body.services.find((service) => service.slug === 'driveway-paving')?.price).toBeNull();
      expect(body.featuredProducts.map((product) => [product.id, product.isSponsored])).toEqual([
        [featured.id, false],
        [plain.id, false],
      ]);
    }
    const missing = await app.inject({ method: 'GET', url: '/api/v1/catalog/categories/not-a-category' });
    expect(missing.statusCode).toBe(404);
  });

  it('lists subcategories filtered by category and kind', async () => {
    const plants = await getCategory('plants-soft-landscaping');
    const products = await get<{ items: Array<{ kind: string; categoryId: string }>; total: number }>(
      `/api/v1/catalog/subcategories?categoryId=${plants.id}&kind=PRODUCT`,
    );
    expect(products.items.every((item) => ['PRODUCT', 'BOTH'].includes(item.kind) && item.categoryId === plants.id)).toBe(true);
    // Flat list of both levels: 18 legacy PRODUCT/BOTH rows + 8 new plant sections + 49 plant sub-sections.
    expect(products.total).toBe(75);
    const services = await get<{ items: Array<{ kind: string }>; total: number }>(`/api/v1/catalog/subcategories?categoryId=${plants.id}&kind=SERVICE`);
    expect(services.total).toBe(11);
    expect(services.items.every((item) => ['SERVICE', 'BOTH'].includes(item.kind))).toBe(true);
    const bad = await app.inject({ method: 'GET', url: '/api/v1/catalog/subcategories?kind=CASH' });
    expect(bad.statusCode).toBe(400);
  });
});

describe('services & units', () => {
  it('lists services by category / subcategory and ranks search matches', async () => {
    const pavers = await getCategory('pavers-hard-landscaping');
    const byCategory = await get<{ items: Array<{ slug: string; category: { slug: string } }>; total: number }>(`/api/v1/catalog/services?categoryId=${pavers.id}`);
    expect(byCategory.total).toBe(7);
    expect(byCategory.items.every((item) => item.category.slug === 'pavers-hard-landscaping')).toBe(true);

    const search = await get<{ items: Array<{ slug: string }>; total: number }>('/api/v1/catalog/services?q=paving');
    expect(search.items.map((item) => item.slug).slice(0, 3)).toEqual(['patio-paving', 'driveway-paving', 'old-paving-removal']);

    const sprinkler = await get<{ items: Array<{ slug: string }> }>('/api/v1/catalog/services?q=sprinkler');
    expect(sprinkler.items[0]?.slug).toBe('sprinkler-system-installation');
  });

  it('returns a service with its indicative price: the city card beats the all-cities card, else "Price on quotation"', async () => {
    await createProfessional({ serviceAreas: [{ citySlug: 'islamabad' }] });
    const islamabad = await getCity('islamabad');
    const rawalpindi = await getCity('rawalpindi');

    const none = await get<{ service: { price: unknown } }>('/api/v1/catalog/services/lawn-grass-installation');
    expect(none.service.price).toBeNull();

    await createRateCard('lawn-grass-installation', 18, { minCharge: 8_000 });
    await createRateCard('lawn-grass-installation', 22, { citySlug: 'islamabad' });
    await createRateCard('lawn-grass-installation', 5, { citySlug: 'islamabad', active: false });

    const body = await get<Record<string, unknown> & { service: { slug: string; defaultUnit: { code: string }; price: unknown; professionalCount?: number } }>(
      `/api/v1/catalog/services/lawn-grass-installation?cityId=${islamabad.id}`,
    );
    expect(Object.keys(body)).toEqual(['service']);
    expect(body.service).toMatchObject({ slug: 'lawn-grass-installation', defaultUnit: { code: 'PER_SQ_FT' } });
    expect(body.service.professionalCount).toBeUndefined();
    expect(body.service.price).toEqual({ rate: 22, unitLabel: 'Per sq ft', minCharge: null, cityScoped: true, label: 'INDICATIVE' });

    const pindi = await get<{ service: { price: unknown } }>(`/api/v1/catalog/services/lawn-grass-installation?cityId=${rawalpindi.id}`);
    expect(pindi.service.price).toEqual({ rate: 18, unitLabel: 'Per sq ft', minCharge: 8_000, cityScoped: false, label: 'INDICATIVE' });
    const list = await get<{ items: Array<{ slug: string; price: { rate: number } | null }> }>(`/api/v1/catalog/services?q=lawn%20grass&cityId=${islamabad.id}`);
    expect(list.items.find((item) => item.slug === 'lawn-grass-installation')?.price?.rate).toBe(22);
    expect((await app.inject({ method: 'GET', url: '/api/v1/catalog/services/no-such-service' })).statusCode).toBe(404);
  });

  it('lists the active units', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/catalog/units' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toContain('max-age');
    const body = res.json<{ items: Array<{ code: string; label: string; shortLabel: string; dimension: string }>; total: number }>();
    expect(body.total).toBe(14);
    expect(body.items[0]).toMatchObject({ code: 'PER_PLANT', label: 'Per plant', shortLabel: 'plant', dimension: 'COUNT' });
  });
});
