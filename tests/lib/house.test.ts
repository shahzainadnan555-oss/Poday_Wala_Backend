/**
 * SINGLE-VENDOR house records (src/lib/house.ts): ensureHouse is idempotent and matches seed-plants.ts,
 * the house user can't be deleted, and the new Phase 0 settings are typed with defaults.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { assertNotHouseUser, ensureHouse, findHouseUserId, getHouse, HOUSE_STORE_SLUG, invalidateHouseCache, isHouseUser } from '../../src/lib/house';
import { getSetting, settingVisibility } from '../../src/lib/settings';
import { authHeaders, buildTestApp, createHouse, createUser, resetDb } from '../helpers';

describe('house records', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('HOUSE_STORE_SLUG equals the slug used by prisma/seed-plants.ts', async () => {
    const source = await readFile(resolve(process.cwd(), 'prisma', 'seed-plants.ts'), 'utf8');
    expect(source).toContain(`slug: '${HOUSE_STORE_SLUG}'`);
  });

  it('ensureHouse creates the user, store and team once (idempotent)', async () => {
    expect(await findHouseUserId()).toBeNull();
    const first = await ensureHouse();
    invalidateHouseCache();
    const second = await ensureHouse();
    expect(second).toEqual(first);
    expect(await getHouse()).toEqual(first);

    const store = await prisma.supplierProfile.findUniqueOrThrow({ where: { id: first.storeId } });
    expect(store).toMatchObject({ slug: HOUSE_STORE_SLUG, businessName: 'Poday Wala', verificationStatus: 'APPROVED', userId: first.userId, isDemo: false });
    const team = await prisma.professionalProfile.findUniqueOrThrow({ where: { id: first.teamProfileId } });
    expect(team).toMatchObject({ displayName: 'Poday Wala', businessName: 'Poday Wala Landscaping', verificationStatus: 'APPROVED', acceptingWork: true, userId: first.userId });
    const user = await prisma.user.findUniqueOrThrow({ where: { id: first.userId } });
    expect(user.status).toBe('ACTIVE');
    expect(await prisma.supplierProfile.count({ where: { slug: HOUSE_STORE_SLUG } })).toBe(1);
    expect(await prisma.professionalProfile.count({ where: { userId: first.userId } })).toBe(1);

    const activeCategories = await prisma.category.count({ where: { active: true } });
    expect(await prisma.professionalCategory.count({ where: { professionalId: first.teamProfileId } })).toBe(activeCategories);
    const openCities = await prisma.city.count({ where: { status: { not: 'INACTIVE' } } });
    expect(await prisma.professionalServiceArea.count({ where: { professionalId: first.teamProfileId } })).toBe(openCities);
  });

  it('reuses an existing store (seed-plants ran first) and adds only the team', async () => {
    const owner = await createUser({ roles: ['SUPPLIER', 'CUSTOMER'] });
    const city = await prisma.city.findUniqueOrThrow({ where: { slug: 'islamabad' } });
    const store = await prisma.supplierProfile.create({
      data: { userId: owner.id, businessName: 'Poday Wala', slug: HOUSE_STORE_SLUG, cityId: city.id, verificationStatus: 'APPROVED' },
    });
    const house = await ensureHouse();
    expect(house.storeId).toBe(store.id);
    expect(house.userId).toBe(owner.id);
    expect(await isHouseUser(owner.id)).toBe(true);
  });

  it('createHouse() adds a delivery area and returns the rows', async () => {
    const house = await createHouse();
    expect(house.store.slug).toBe(HOUSE_STORE_SLUG);
    expect(house.team.id).toBe(house.teamProfileId);
    expect(await prisma.supplierDeliveryArea.count({ where: { supplierId: house.storeId } })).toBe(1);
    await createHouse();
    expect(await prisma.supplierDeliveryArea.count({ where: { supplierId: house.storeId } })).toBe(1);
  });

  it('the house user is protected (409 HOUSE_ACCOUNT); other users are not', async () => {
    const house = await createHouse();
    await expect(assertNotHouseUser(house.userId)).rejects.toMatchObject({ code: 'HOUSE_ACCOUNT', statusCode: 409 });
    const other = await createUser();
    await expect(assertNotHouseUser(other.id)).resolves.toBeUndefined();

    const app = await buildTestApp();
    try {
      const res = await app.inject({ method: 'DELETE', url: '/api/v1/me', headers: await authHeaders(house.user), payload: { confirm: 'DELETE' } });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('HOUSE_ACCOUNT');
      expect((await prisma.user.findUniqueOrThrow({ where: { id: house.userId } })).status).toBe('ACTIVE');
    } finally {
      await app.close();
    }
  });
});

describe('single-vendor settings', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('new settings have typed defaults', async () => {
    expect(await getSetting('business.legalName')).toBe('Poday Wala');
    expect(await getSetting('business.ntn')).toBe('');
    expect(await getSetting('business.address')).toBe('');
    expect(await getSetting('business.whatsapp')).toBe('+92 371 3391988');
    expect(await getSetting('services.quoteTargetHours')).toBe(48);
    expect(await getSetting('orders.defaultDeliveryFee')).toBe(200);
    expect(await getSetting('orders.autoCompleteDays')).toBe(3);
    expect(await getSetting('store.lowStockThreshold')).toBe(5);
  });

  it('marketplace settings are hidden from the admin screen; otp is super-admin only', () => {
    expect(settingVisibility('commission.defaultServiceBps')).toBe('HIDDEN');
    expect(settingVisibility('projects.maxInvites')).toBe('HIDDEN');
    expect(settingVisibility('otp.maxAttempts')).toBe('SUPER_ADMIN');
    expect(settingVisibility('business.ntn')).toBe('VISIBLE');
    expect(settingVisibility('unknown.key')).toBe('HIDDEN');
  });
});
