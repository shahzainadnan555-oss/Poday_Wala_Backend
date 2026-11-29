/**
 * Seeds (single-vendor, docs/SINGLE_VENDOR_PLAN.md §3.6):
 *   - the reference seed is idempotent and (with `house`, as `npm run db:seed` runs it) creates the house store
 *     and team plus one whole-city delivery fee per open city, only when the store has none;
 *   - it no longer seeds seller subscription plans or commission rules;
 *   - the demo seed creates no store other than the house store and no professional other than the house team;
 *     sample products live in the house store; sample staff and crew exist.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { seedReference } from '../../prisma/seed';
import { seedDemo } from '../../prisma/seed-demo';
import { prisma } from '../../src/lib/db';
import { HOUSE_STORE_SLUG, invalidateHouseCache } from '../../src/lib/house';
import { resetDb } from '../helpers';

describe('seeds', () => {
  beforeEach(async () => {
    await resetDb();
    invalidateHouseCache();
  });

  it('seedReference is idempotent and creates the house store and team (with delivery fees once)', async () => {
    await prisma.subscriptionPlan.deleteMany({});
    await prisma.commissionRule.deleteMany({});
    const first = await seedReference(prisma, { house: true });
    expect(first.house).not.toBeNull();
    const openCities = await prisma.city.count({ where: { status: { not: 'INACTIVE' } } });
    expect(first.houseDeliveryAreas).toBe(openCities);
    const store = await prisma.supplierProfile.findUniqueOrThrow({ where: { slug: HOUSE_STORE_SLUG } });
    expect(store).toMatchObject({ id: first.house?.storeId, verificationStatus: 'APPROVED', isDemo: false });
    const team = await prisma.professionalProfile.findUniqueOrThrow({ where: { id: first.house?.teamProfileId } });
    expect(team).toMatchObject({ userId: store.userId, displayName: 'Poday Wala', verificationStatus: 'APPROVED' });
    const fees = await prisma.supplierDeliveryArea.findMany({ where: { supplierId: store.id } });
    expect(fees.every((fee) => fee.deliveryFee === 200 && fee.etaDays === 3 && fee.areaId === null)).toBe(true);

    // An owner edit survives a re-run; nothing is duplicated.
    await prisma.supplierDeliveryArea.updateMany({ where: { supplierId: store.id }, data: { deliveryFee: 750 } });
    const second = await seedReference(prisma, { house: true });
    expect(second).toMatchObject({ provinces: 0, cities: 0, areas: 0, units: 0, categories: 0, subcategories: 0, services: 0, aiPackages: 0, settings: 0, houseDeliveryAreas: 0 });
    expect(second.house).toEqual(first.house);
    expect(await prisma.supplierProfile.count({ where: { slug: HOUSE_STORE_SLUG } })).toBe(1);
    expect(await prisma.professionalProfile.count({ where: { userId: store.userId } })).toBe(1);
    expect(await prisma.supplierDeliveryArea.count({ where: { supplierId: store.id, deliveryFee: 750 } })).toBe(openCities);

    // Seller plans and commission rules are no longer seeded.
    expect(await prisma.subscriptionPlan.count()).toBe(0);
    expect(await prisma.commissionRule.count()).toBe(0);
  });

  it('seedDemo creates only the house store and team, house sample products, staff and crew - and is re-runnable', async () => {
    const summary = await seedDemo(prisma);
    const stores = await prisma.supplierProfile.findMany({ select: { slug: true } });
    expect(stores.map((store) => store.slug)).toEqual([HOUSE_STORE_SLUG]);
    const house = await prisma.supplierProfile.findUniqueOrThrow({ where: { slug: HOUSE_STORE_SLUG } });
    const professionals = await prisma.professionalProfile.findMany({ select: { userId: true } });
    expect(professionals).toEqual([{ userId: house.userId }]);

    expect(summary.products).toBeGreaterThanOrEqual(20);
    const demoProducts = await prisma.product.findMany({ where: { isDemo: true }, include: { category: { select: { slug: true } } } });
    expect(demoProducts.every((product) => product.supplierId === house.id && product.description?.startsWith('Sample listing for testing.'))).toBe(true);
    expect(demoProducts.some((product) => product.category.slug === 'plants-soft-landscaping')).toBe(false);

    expect(await prisma.review.count({ where: { isDemo: true, targetType: { not: 'PRODUCT' } } })).toBe(0);
    const opsStaff = await prisma.user.findUniqueOrThrow({ where: { email: 'sample.staff-ops@demo.podaywala.local' } });
    expect(opsStaff).toMatchObject({ roles: ['ADMIN', 'CUSTOMER'], adminPermissions: ['PROJECTS', 'ORDERS', 'SUPPORT', 'CATALOG'] });
    const crewLead = await prisma.user.findUniqueOrThrow({ where: { email: 'sample.crew-lead@demo.podaywala.local' } });
    expect(crewLead.adminPermissions).toEqual(['FIELD_TEAM']);
    expect(await prisma.teamMember.findFirst({ where: { userId: crewLead.id } })).toMatchObject({ name: 'Sample - Crew lead Imran', isDemo: true });
    expect(await prisma.teamMember.count({ where: { isDemo: true, userId: null } })).toBe(2);
    expect(await prisma.user.count({ where: { roles: { hasSome: ['PROFESSIONAL', 'SUPPLIER'] }, id: { not: house.userId } } })).toBe(0);

    const again = await seedDemo(prisma);
    expect(again).toMatchObject({ products: 0, rateCards: 0, customers: 0, reviews: 0, staff: 0, teamMembers: 0, homeBanners: 0 });
  });
});
