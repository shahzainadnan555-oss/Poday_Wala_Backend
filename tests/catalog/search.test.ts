/**
 * GET /api/v1/search - grouped results (single-vendor: exactly categories, services and products) and validation.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildTestApp, createProduct, createProfessional, createSupplier, createUser, getCity, resetDb } from '../helpers';
import { createSponsoredListing } from './factories';

let app: FastifyInstance;

interface Group<T> {
  items: T[];
  total: number;
}
interface SearchBody {
  query: string;
  categories: Group<{ slug: string; matchedSubcategories: Array<{ slug: string }> }>;
  services: Group<{ slug: string }>;
  products: Group<{ id: string; isSponsored: boolean }>;
}

async function search(query: string): Promise<SearchBody> {
  const res = await app.inject({ method: 'GET', url: `/api/v1/search?${query}` });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<SearchBody>();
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

describe('grouped search', () => {
  it('groups categories, services and products only - response keys are exactly query, categories, services, products', async () => {
    const { supplier } = await createSupplier({ businessName: 'Fountain Depot' });
    const product = await createProduct({ supplierId: supplier.id, name: 'Three-tier garden fountain', categorySlug: 'irrigation-water-features', subcategorySlug: 'water-fountains' });
    const { profile } = await createProfessional({ displayName: 'Ali Water Works', categorySlugs: ['irrigation-water-features'] });
    await createProduct({ name: 'Snake plant' });

    const body = await search('q=fountain');
    expect(Object.keys(body).sort()).toEqual(['categories', 'products', 'query', 'services']);
    expect(body.query).toBe('fountain');
    expect(body.categories.items.map((item) => item.slug)).toEqual(['irrigation-water-features']);
    expect(body.categories.items[0]?.matchedSubcategories.map((sub) => sub.slug)).toEqual(['water-fountains']);
    expect(body.services.items.map((item) => item.slug)).toEqual(['fountain-installation']);
    expect(body.products.items.map((item) => item.id)).toEqual([product.id]);
    // Professionals and suppliers are never returned (even with a matching name).
    expect(JSON.stringify(body)).not.toContain(profile.id);
    expect(JSON.stringify(body)).not.toContain('Ali Water Works');
  });

  it('caps each group at `limit` and reports totals', async () => {
    for (let i = 0; i < 4; i += 1) await createProduct({ name: `Clay pot ${i}` });
    const body = await search('q=pot&limit=2');
    expect(body.products.items).toHaveLength(2);
    expect(body.products.total).toBe(4);
  });

  it('applies the city filter and ignores sponsored listings', async () => {
    const owner = await createUser({ roles: ['SUPPLIER'] });
    const rawalpindi = await getCity('rawalpindi');
    const { supplier: pindi } = await createSupplier({ citySlug: 'rawalpindi', deliveryAreas: [{ citySlug: 'rawalpindi' }] });
    const { supplier: isb } = await createSupplier({ deliveryAreas: [{ citySlug: 'islamabad' }] });
    const near = await createProduct({ supplierId: pindi.id, name: 'Lamp post' });
    const sponsored = await createProduct({ supplierId: pindi.id, name: 'Lamp deluxe' });
    await createProduct({ supplierId: isb.id, name: 'Lamp far away' });
    await createSponsoredListing({ ownerUserId: owner.id, targetType: 'PRODUCT', targetId: sponsored.id, placement: 'SEARCH_TOP' });

    const body = await search(`q=lamp&cityId=${rawalpindi.id}`);
    expect(body.products.items.map((item) => [item.id, item.isSponsored]).sort()).toEqual(
      [
        [sponsored.id, false],
        [near.id, false],
      ].sort(),
    );
    expect(body.products.total).toBe(2);
  });

  it('requires at least 2 usable characters', async () => {
    for (const query of ['', 'q=', 'q=a', 'q=%20%20a%20', 'q=%25%25', 'q=ab&limit=50']) {
      const res = await app.inject({ method: 'GET', url: `/api/v1/search?${query}` });
      expect(res.statusCode, query).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });
});
