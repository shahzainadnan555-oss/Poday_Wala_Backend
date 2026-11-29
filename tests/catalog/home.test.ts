/**
 * GET /api/v1/home - shape and honesty of every section (single-vendor: no professionals or suppliers rails;
 * services carry an indicative rate-card price; plant sections; product and Poday Wala service reviews).
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { generateRef } from '../../src/lib/refs';
import { authHeaders, buildTestApp, createHouse, createProduct, createProfessional, createUser, getCity, getSubcategory, getUnit, resetDb } from '../helpers';
import { createBanner, createReviewRow, createSponsoredListing, days } from './factories';

let app: FastifyInstance;

interface HomeBody {
  city: { id: string; slug: string } | null;
  banners: Array<{ id: string; title: string; isSponsored: boolean; ctaRoute: string | null; ctaLabel: string | null; imageKey: string | null }>;
  categories: Array<{ slug: string; subcategories?: unknown }>;
  popularServices: Array<{ slug: string; price: { rate: number; cityScoped: boolean; label: string; unitLabel: string; minCharge: number | null } | null }>;
  recommendedProducts: Array<{ id: string; isSponsored: boolean }>;
  plantSections: Array<{ slug: string; imageKey: string | null; counts: { products: number } }>;
  reviews: Array<{ id: string; rating: number; author: { firstName: string; areaName: string | null }; target: { type: string; name: string } }>;
  ai: { introAvailable: boolean | null };
}

async function home(query = '', headers: Record<string, string> = {}): Promise<HomeBody> {
  const res = await app.inject({ method: 'GET', url: `/api/v1/home${query ? `?${query}` : ''}`, headers });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<HomeBody>();
}

async function rateCard(serviceSlug: string, rate: number, citySlug?: string) {
  const service = await prisma.service.findUniqueOrThrow({ where: { slug: serviceSlug } });
  const unit = await getUnit('PER_SQ_FT');
  const city = citySlug ? await getCity(citySlug) : null;
  await prisma.rateCard.create({ data: { key: `${serviceSlug}-${rate}`, label: serviceSlug, serviceId: service.id, cityId: city?.id ?? null, unitId: unit.id, rate } });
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

describe('home feed', () => {
  it('has exactly the single-vendor sections; signed out → ai.introAvailable null and no city', async () => {
    const body = await home();
    expect(Object.keys(body).sort()).toEqual(['ai', 'banners', 'categories', 'city', 'plantSections', 'popularServices', 'recommendedProducts', 'reviews'].sort());
    expect(body).not.toHaveProperty('featuredProfessionals');
    expect(body).not.toHaveProperty('featuredSuppliers');
    expect(body.city).toBeNull();
    expect(body.ai.introAvailable).toBeNull();
    expect(body.categories).toHaveLength(8);
    expect(body.categories[0]?.subcategories).toBeUndefined();
    // Nothing is invented: no products, no plant sections without products, no reviews; services without a
    // rate card say "Price on quotation" (null).
    expect(body.recommendedProducts).toEqual([]);
    expect(body.plantSections).toEqual([]);
    expect(body.reviews).toEqual([]);
    expect(body.popularServices).toHaveLength(8);
    expect(body.popularServices.every((service) => service.price === null)).toBe(true);
  });

  it('ranks popular services by real demand, then catalogue order, with the rate-card price (city beats all-cities)', async () => {
    const customer = await createUser();
    const city = await getCity('islamabad');
    const fountain = await prisma.service.findUniqueOrThrow({ where: { slug: 'fountain-installation' } });
    for (let i = 0; i < 2; i += 1) {
      await prisma.project.create({
        data: { ref: generateRef('PRJ'), customerId: customer.id, title: 'Fountain', cityId: city.id, status: 'SUBMITTED', services: { create: [{ serviceId: fountain.id }] } },
      });
    }
    // Draft projects do not count as demand.
    const drip = await prisma.service.findUniqueOrThrow({ where: { slug: 'drip-irrigation-installation' } });
    await prisma.project.create({ data: { ref: generateRef('PRJ'), customerId: customer.id, title: 'Draft', cityId: city.id, status: 'DRAFT', services: { create: [{ serviceId: drip.id }] } } });
    await rateCard('fountain-installation', 30_000);
    await rateCard('fountain-installation', 35_000, 'islamabad');

    const all = await home();
    expect(all.popularServices[0]?.slug).toBe('fountain-installation');
    expect(all.popularServices[0]?.price).toEqual({ rate: 30_000, unitLabel: 'Per sq ft', minCharge: null, cityScoped: false, label: 'INDICATIVE' });
    expect(all.popularServices.map((service) => service.slug)).not.toContain('drip-irrigation-installation');
    const isb = await home(`cityId=${city.id}`);
    expect(isb.popularServices[0]?.price).toMatchObject({ rate: 35_000, cityScoped: true });
  });

  it('recommends Poday Wala products (featured first) and ignores sponsored listings; shows plant sections with products', async () => {
    const house = await createHouse();
    const owner = await createUser({ roles: ['SUPPLIER'] });
    const roses = await getSubcategory('plants-soft-landscaping', 'roses');
    const popular = await createProduct({ supplierId: house.storeId, subcategorySlug: 'roses' });
    await prisma.product.update({ where: { id: popular.id }, data: { soldCount: 99 } });
    const featured = await createProduct({ supplierId: house.storeId });
    await prisma.product.update({ where: { id: featured.id }, data: { isFeatured: true } });
    const legacySponsored = await createProduct({ supplierId: house.storeId });
    await createSponsoredListing({ ownerUserId: owner.id, targetType: 'PRODUCT', targetId: legacySponsored.id, placement: 'HOME_FEATURED' });

    const body = await home();
    expect(body.recommendedProducts.map((p) => p.id).slice(0, 2)).toEqual([featured.id, popular.id]);
    expect(body.recommendedProducts.every((p) => p.isSponsored === false)).toBe(true);
    // The section holding the roses (a level-2 section, or the parent of the roses sub-section) counts 1 product.
    const sectionSlug = roses.parentId ? (await prisma.subcategory.findUniqueOrThrow({ where: { id: roses.parentId } })).slug : roses.slug;
    expect(body.plantSections.map((row) => [row.slug, row.counts.products])).toContainEqual([sectionSlug, 1]);
    expect(body.plantSections.every((row) => row.counts.products > 0 && Boolean(row.imageKey))).toBe(true);
  });

  it('shows only live banners for the audience and city, never flags a banner as sponsored and keeps CTAs in-app', async () => {
    const islamabad = await getCity('islamabad');
    const rawalpindi = await getCity('rawalpindi');
    const live = await createBanner({ title: 'Live', sortOrder: 1 });
    const sponsored = await createBanner({ title: 'Sponsored', isSponsored: true, sortOrder: 2 });
    const isbOnly = await createBanner({ title: 'Islamabad only', cityId: islamabad.id, sortOrder: 3 });
    const external = await createBanner({ title: 'External', ctaRoute: 'https://example.com/promo', sortOrder: 4 });
    await createBanner({ title: 'Protocol relative', ctaRoute: '//evil.example', sortOrder: 5 });
    await createBanner({ title: 'Pindi only', cityId: rawalpindi.id });
    await createBanner({ title: 'Inactive', active: false });
    await createBanner({ title: 'Future', startsAt: new Date(Date.now() + days(1)) });
    await createBanner({ title: 'Ended', endsAt: new Date(Date.now() - days(1)) });
    await createBanner({ title: 'Pros only', audience: 'PROFESSIONAL' });

    const body = await home(`cityId=${islamabad.id}`);
    expect(body.banners.map((banner) => banner.title)).toEqual(['Live', 'Sponsored', 'Islamabad only', 'External', 'Protocol relative']);
    // Single-vendor: there are no paid placements, even if a legacy row says isSponsored.
    expect(body.banners.find((banner) => banner.id === sponsored.id)?.isSponsored).toBe(false);
    expect(body.banners.find((banner) => banner.id === live.id)).toMatchObject({ isSponsored: false, ctaRoute: '/design/new', imageKey: 'hero.garden' });
    expect(body.banners.find((banner) => banner.id === external.id)).toMatchObject({ ctaRoute: null, ctaLabel: null });
    expect(body.banners.find((banner) => banner.title === 'Protocol relative')?.ctaRoute).toBeNull();
    expect(body.banners.map((banner) => banner.id)).toContain(isbOnly.id);
  });

  it('shows recent published 4-5 star product and Poday Wala service reviews with first name only', async () => {
    const house = await createHouse();
    const { profile: otherPro } = await createProfessional();
    const product = await createProduct({ supplierId: house.storeId });
    const author = await createUser({ name: 'Ayesha Siddiqui', email: 'ayesha.private@test.podaywala.local' });
    const five = await createReviewRow({ authorUserId: author.id, targetType: 'PROFESSIONAL', targetId: house.teamProfileId, rating: 5 });
    const four = await createReviewRow({ authorUserId: author.id, targetType: 'PRODUCT', targetId: product.id, rating: 4, createdAt: new Date(Date.now() - days(1)) });
    await createReviewRow({ authorUserId: author.id, targetType: 'PROFESSIONAL', targetId: house.teamProfileId, rating: 3 });
    await createReviewRow({ authorUserId: author.id, targetType: 'PROFESSIONAL', targetId: house.teamProfileId, rating: 5, status: 'FLAGGED' });
    await createReviewRow({ authorUserId: author.id, targetType: 'PROFESSIONAL', targetId: house.teamProfileId, rating: 5, status: 'HIDDEN' });
    // Legacy reviews of other professionals / stores are not shown.
    await createReviewRow({ authorUserId: author.id, targetType: 'PROFESSIONAL', targetId: otherPro.id, rating: 5 });
    await createReviewRow({ authorUserId: author.id, targetType: 'SUPPLIER', targetId: house.storeId, rating: 5 });

    const res = await app.inject({ method: 'GET', url: '/api/v1/home' });
    const body = res.json<HomeBody>();
    expect(body.reviews.map((review) => review.id)).toEqual([five.id, four.id]);
    expect(body.reviews[0]?.target).toMatchObject({ type: 'SERVICE', name: 'Poday Wala' });
    expect(body.reviews[1]?.target).toMatchObject({ type: 'PRODUCT' });
    expect(body.reviews[0]?.author).toEqual({ firstName: 'Ayesha', areaName: null, cityName: 'Islamabad' });
    expect(res.body).not.toContain('Siddiqui');
    expect(res.body).not.toContain('ayesha.private');
  });

  it('defaults to the signed-in user city and reports AI intro availability', async () => {
    const user = await createUser({ citySlug: 'rawalpindi' });
    const headers = await authHeaders(user);
    const before = await home('', headers);
    expect(before.city?.slug).toBe('rawalpindi');
    expect(before.ai.introAvailable).toBe(true);

    await prisma.aiCreditTxn.create({ data: { userId: user.id, kind: 'GRANT_INTRO', generationDelta: 1, editDelta: 1 } });
    expect((await home('', headers)).ai.introAvailable).toBe(false);

    await prisma.aiPackage.update({ where: { code: 'INTRO' }, data: { active: false } });
    const other = await createUser();
    expect((await home('', await authHeaders(other))).ai.introAvailable).toBe(false);
  });

  it('rejects an invalid token (so the app refreshes) and an unknown city', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/home', headers: { authorization: 'Bearer not-a-token' } });
    expect(res.statusCode).toBe(401);
    const unknown = await app.inject({ method: 'GET', url: '/api/v1/home?cityId=01900000-0000-7000-8000-000000000000' });
    expect(unknown.statusCode).toBe(400);
  });
});
