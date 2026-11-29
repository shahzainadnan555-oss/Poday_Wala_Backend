/**
 * prisma/convert-single-vendor.ts (WS2): dry run writes nothing, --apply converts marketplace sample data,
 * never touches the house store / user / products, and a second run reports 0 changes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { convertSingleVendor } from '../../prisma/convert-single-vendor';
import { prisma } from '../../src/lib/db';
import { createHouse, createProduct, createProfessional, createSupplier, createUser, getCategory, getCity, resetDb } from '../helpers';

describe('single-vendor dev data conversion', () => {
  let house: Awaited<ReturnType<typeof createHouse>>;
  let sampleStore: Awaited<ReturnType<typeof createSupplier>>;
  let samplePro: Awaited<ReturnType<typeof createProfessional>>;
  let houseProduct: string;
  let sampleProduct: string;
  let openProject: string;
  let quotation: string;
  let bookingId: string;
  let conversationId: string;

  beforeAll(async () => {
    await resetDb();
    house = await createHouse();
    houseProduct = (await createProduct({ supplierId: house.storeId })).id;
    sampleStore = await createSupplier();
    await prisma.supplierProfile.update({ where: { id: sampleStore.supplier.id }, data: { isDemo: true } });
    sampleProduct = (await createProduct({ supplierId: sampleStore.supplier.id })).id;
    samplePro = await createProfessional();
    await prisma.professionalProfile.update({ where: { id: samplePro.profile.id }, data: { isDemo: true } });
    await prisma.commissionRule.create({ data: { name: 'Old', scope: 'DEFAULT_SERVICE', rateBps: 1000 } });

    const customer = await createUser({ phoneVerified: true });
    const city = await getCity('islamabad');
    const category = await getCategory('pavers-hard-landscaping');
    const mkProject = (ref: string, status: 'QUOTATIONS_RECEIVED' | 'IN_PROGRESS') =>
      prisma.project.create({ data: { ref, customerId: customer.id, title: `Project ${ref}`, cityId: city.id, status, categories: { create: [{ categoryId: category.id }] } } });
    const p1 = await mkProject('PW-PRJ-CONV01', 'QUOTATIONS_RECEIVED');
    openProject = p1.id;
    await prisma.projectInvite.create({ data: { projectId: p1.id, professionalId: samplePro.profile.id, status: 'QUOTED' } });
    quotation = (
      await prisma.quotation.create({
        data: { ref: 'PW-QTN-CONV01', projectId: p1.id, professionalId: samplePro.profile.id, serviceDescription: 'Paving', labourCost: 1000, total: 1000, validUntil: new Date(Date.now() + 86_400_000), status: 'SUBMITTED' },
      })
    ).id;
    const p2 = await mkProject('PW-PRJ-CONV02', 'IN_PROGRESS');
    const q2 = await prisma.quotation.create({
      data: { ref: 'PW-QTN-CONV02', projectId: p2.id, professionalId: samplePro.profile.id, serviceDescription: 'Paving', labourCost: 2000, total: 2000, validUntil: new Date(Date.now() + 86_400_000), status: 'ACCEPTED' },
    });
    bookingId = (await prisma.booking.create({ data: { ref: 'PW-BKG-CONV02', projectId: p2.id, quotationId: q2.id, customerId: customer.id, professionalId: samplePro.profile.id, totalAmount: 2000, commissionRateBps: 1000, paymentPlan: 'FULL_UPFRONT', status: 'IN_PROGRESS' } })).id;
    conversationId = (await prisma.conversation.create({ data: { projectId: p2.id, customerId: customer.id, professionalId: samplePro.profile.id } })).id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('dry run plans the changes and writes nothing', async () => {
    const report = await convertSingleVendor({ apply: false });
    expect(report.apply).toBe(false);
    expect(report.steps.sampleStores).toMatchObject({ productsArchived: 1, usersSuspended: 1 });
    expect(report.steps.sampleProfessionals).toMatchObject({ quotationsWithdrawn: 1, projectsMovedToHouse: 1, bookingsMovedToHouse: 1, conversationsMovedToHouse: 1, usersSuspended: 1 });
    expect(report.steps.roles?.usersWithLegacyRolesRemoved).toBe(2);
    expect(report.steps.commissionRules?.rulesDeactivated).toBe(1);
    expect(report.totalChanges).toBeGreaterThan(0);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: sampleProduct } })).status).toBe('ACTIVE');
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).professionalId).toBe(samplePro.profile.id);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: samplePro.user.id } })).status).toBe('ACTIVE');
  });

  it('applies the conversion without touching the house records', async () => {
    const report = await convertSingleVendor({ apply: true });
    expect(report.totalChanges).toBeGreaterThan(0);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: sampleProduct } })).status).toBe('ARCHIVED');
    expect((await prisma.product.findUniqueOrThrow({ where: { id: houseProduct } })).status).toBe('ACTIVE');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: house.userId } })).status).toBe('ACTIVE');
    expect(await prisma.supplierProfile.findUniqueOrThrow({ where: { id: house.storeId } })).toMatchObject({ verificationStatus: 'APPROVED' });

    for (const id of [sampleStore.user.id, samplePro.user.id]) {
      const user = await prisma.user.findUniqueOrThrow({ where: { id } });
      expect(user).toMatchObject({ status: 'SUSPENDED', suspendedReason: 'Marketplace closed (single-vendor)', activeRole: 'CUSTOMER' });
      expect(user.roles).toEqual(['CUSTOMER']);
    }
    expect((await prisma.quotation.findUniqueOrThrow({ where: { id: quotation } })).status).toBe('WITHDRAWN');
    expect((await prisma.project.findUniqueOrThrow({ where: { id: openProject } })).status).toBe('AWAITING_QUOTATIONS');
    expect(await prisma.projectInvite.findUniqueOrThrow({ where: { projectId_professionalId: { projectId: openProject, professionalId: house.teamProfileId } } })).toMatchObject({ status: 'INVITED' });
    expect((await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } })).professionalId).toBe(house.teamProfileId);
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } })).professionalId).toBe(house.teamProfileId);
    expect(await prisma.commissionRule.count({ where: { active: true } })).toBe(0);
    expect(await prisma.appSetting.count({ where: { key: { startsWith: 'business.' } } })).toBeGreaterThanOrEqual(4);
  });

  it('is idempotent: a second run reports 0 changes', async () => {
    const report = await convertSingleVendor({ apply: true });
    expect(report.totalChanges).toBe(0);
  });
});
