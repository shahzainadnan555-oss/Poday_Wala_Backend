/**
 * The hidden "house" records of the single-vendor model (docs/SINGLE_VENDOR_PLAN.md §1.2).
 *
 * Poday Wala sells every product and does every service itself. To keep the required foreign keys
 * (Product.supplierId, Order.supplierId, Quotation/Booking/Conversation.professionalId) working, they all
 * point at internal records owned by one passwordless "house" user:
 *
 *   - house user   : User with email PLANT_STORE_OWNER_EMAIL (default store@podaywala.local). Always ACTIVE;
 *                    nobody signs in as it (staff use their own ADMIN accounts).
 *   - house store  : SupplierProfile slug "poday-wala-official" - owns every product; its SupplierDeliveryArea
 *                    rows are the delivery fee table per city.
 *   - house team   : ProfessionalProfile of the same user ("Poday Wala") - the professionalId of every
 *                    quotation, booking and conversation.
 *
 *   import { getHouse, isHouseUser, assertNotHouseUser } from '../../lib/house';
 *   // isHouseUser / findHouseUserId / assertNotHouseUser are read-only; getHouse / ensureHouse may create rows.
 *   const { storeId, teamProfileId } = await getHouse();
 *
 * ensureHouse() uses the same lookup/creation semantics as prisma/seed-plants.ts ensureStore() (user by
 * email, store by slug), so whichever runs first the result is identical. seed-plants.ts does not create the
 * team profile; ensureHouse creates it lazily. Delivery areas are NOT touched here (seed-plants.ts and the
 * reference seed own them; admins edit them).
 */
import { AppError } from './errors';
import { prisma, isPrismaError, type Db } from './db';

/** Must equal STORE.slug in prisma/seed-plants.ts. */
export const HOUSE_STORE_SLUG = 'poday-wala-official';
export const HOUSE_STORE_NAME = 'Poday Wala';
export const HOUSE_TEAM_DISPLAY_NAME = 'Poday Wala';
export const HOUSE_TEAM_BUSINESS_NAME = 'Poday Wala Landscaping';
/** Same default city as seed-plants.ts (falls back to the first city when it is missing). */
const HOUSE_CITY_SLUG = 'islamabad';
const HOUSE_STORE_CATEGORY_SLUG = 'plants-soft-landscaping';
const HOUSE_STORE_DESCRIPTION =
  'The official Poday Wala plant store: indoor plants, flowering plants, fruit plants, herbs, vegetables, trees and palms - delivered across Pakistan.';
const HOUSE_TEAM_BIO = "Poday Wala's own trained landscaping team.";
const CACHE_MS = 60_000;

export interface House {
  userId: string;
  storeId: string;
  teamProfileId: string;
}

/** The house user's email (PLANT_STORE_OWNER_EMAIL, same normalisation as seed-plants.ts). */
export function houseOwnerEmail(): string {
  return (process.env.PLANT_STORE_OWNER_EMAIL ?? 'store@podaywala.local').trim().toLowerCase();
}

async function houseCity(db: Db): Promise<{ id: string }> {
  const city =
    (await db.city.findUnique({ where: { slug: HOUSE_CITY_SLUG }, select: { id: true } })) ??
    (await db.city.findFirst({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: { id: true } }));
  if (!city) throw new Error('ensureHouse: no city exists - run the reference seed first');
  return city;
}

async function ensureHouseUser(db: Db, cityId: string, now: Date): Promise<string> {
  const email = houseOwnerEmail();
  const existing = await db.user.findUnique({ where: { email }, select: { id: true } });
  if (existing) return existing.id;
  try {
    const user = await db.user.create({
      data: {
        name: 'Poday Wala Store',
        email,
        emailVerifiedAt: now,
        roles: ['SUPPLIER', 'CUSTOMER'],
        activeRole: 'SUPPLIER',
        cityId,
        identities: { create: [{ provider: 'EMAIL', providerUserId: email, email, verifiedAt: now }] },
      },
      select: { id: true },
    });
    return user.id;
  } catch (error) {
    if (!isPrismaError(error, 'P2002')) throw error;
    return (await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } })).id;
  }
}

async function ensureHouseStore(db: Db, fallbackUserId: () => Promise<string>, cityId: string, now: Date): Promise<{ id: string; userId: string; logoMediaId: string | null }> {
  const select = { id: true, userId: true, logoMediaId: true } as const;
  const existing = await db.supplierProfile.findUnique({ where: { slug: HOUSE_STORE_SLUG }, select });
  if (existing) return existing;
  const userId = await fallbackUserId();
  const category = await db.category.findUnique({ where: { slug: HOUSE_STORE_CATEGORY_SLUG }, select: { id: true } });
  try {
    return await db.supplierProfile.create({
      data: {
        userId,
        businessName: HOUSE_STORE_NAME,
        slug: HOUSE_STORE_SLUG,
        description: HOUSE_STORE_DESCRIPTION,
        cityId,
        verificationStatus: 'APPROVED',
        verifiedAt: now,
        categoryIds: category ? [category.id] : [],
      },
      select,
    });
  } catch (error) {
    if (!isPrismaError(error, 'P2002')) throw error;
    return db.supplierProfile.findUniqueOrThrow({ where: { slug: HOUSE_STORE_SLUG }, select });
  }
}

async function ensureHouseTeam(db: Db, userId: string, cityId: string, avatarMediaId: string | null, now: Date): Promise<string> {
  let profile = await db.professionalProfile.findUnique({ where: { userId }, select: { id: true } });
  if (!profile) {
    try {
      profile = await db.professionalProfile.create({
        data: {
          userId,
          displayName: HOUSE_TEAM_DISPLAY_NAME,
          businessName: HOUSE_TEAM_BUSINESS_NAME,
          bio: HOUSE_TEAM_BIO,
          cityId,
          avatarMediaId,
          verificationStatus: 'APPROVED',
          verifiedAt: now,
          acceptingWork: true,
        },
        select: { id: true },
      });
    } catch (error) {
      if (!isPrismaError(error, 'P2002')) throw error;
      profile = await db.professionalProfile.findUniqueOrThrow({ where: { userId }, select: { id: true } });
    }
  }

  // Top up categories (all active) and service areas (every non-inactive city, whole city) - additive only.
  const [categories, haveCategories, cities, haveAreas] = await Promise.all([
    db.category.findMany({ where: { active: true }, select: { id: true } }),
    db.professionalCategory.findMany({ where: { professionalId: profile.id }, select: { categoryId: true } }),
    db.city.findMany({ where: { status: { not: 'INACTIVE' } }, select: { id: true } }),
    db.professionalServiceArea.findMany({ where: { professionalId: profile.id, areaId: null }, select: { cityId: true } }),
  ]);
  const hasCategory = new Set(haveCategories.map((row) => row.categoryId));
  const missingCategories = categories.filter((c) => !hasCategory.has(c.id));
  if (missingCategories.length > 0) {
    await db.professionalCategory.createMany({ data: missingCategories.map((c) => ({ professionalId: profile.id, categoryId: c.id })), skipDuplicates: true });
  }
  const hasArea = new Set(haveAreas.map((row) => row.cityId));
  const missingAreas = cities.filter((c) => !hasArea.has(c.id));
  if (missingAreas.length > 0) {
    await db.professionalServiceArea.createMany({ data: missingAreas.map((c) => ({ professionalId: profile.id, cityId: c.id, areaId: null })) });
  }
  return profile.id;
}

/**
 * Idempotent: finds or creates the house user, store and team profile. Never changes an existing store,
 * user or the delivery areas. Safe to call from seeds, scripts and tests (needs the reference data).
 */
export async function ensureHouse(db: Db = prisma): Promise<House> {
  const now = new Date();
  const city = await houseCity(db);
  // The store is authoritative for the house user (it may predate a change of PLANT_STORE_OWNER_EMAIL).
  const store = await ensureHouseStore(db, () => ensureHouseUser(db, city.id, now), city.id, now);
  const teamProfileId = await ensureHouseTeam(db, store.userId, city.id, store.logoMediaId, now);
  const house: House = { userId: store.userId, storeId: store.id, teamProfileId };
  if (db === prisma) cache = { house, at: Date.now() };
  return house;
}

let cache: { house: House; at: number } | null = null;
let inflight: Promise<House> | null = null;

/** The house ids, cached for 60 s (ensureHouse on a cache miss). Pass a tx to read inside a transaction. */
export async function getHouse(db: Db = prisma): Promise<House> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.house;
  if (db !== prisma) return ensureHouse(db);
  inflight ??= ensureHouse(prisma).finally(() => {
    inflight = null;
  });
  return inflight;
}

/** Drops the cached ids (tests call it after resetDb()). */
export function invalidateHouseCache(): void {
  cache = null;
  inflight = null;
}

/**
 * Read-only lookup of the house user id (store owner by slug, else the user with the house email), or null
 * when no house records exist yet. Never creates rows (safe in tests that do not need the house).
 */
export async function findHouseUserId(db: Db = prisma): Promise<string | null> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.house.userId;
  const store = await db.supplierProfile.findUnique({ where: { slug: HOUSE_STORE_SLUG }, select: { userId: true } });
  if (store) return store.userId;
  const user = await db.user.findUnique({ where: { email: houseOwnerEmail() }, select: { id: true } });
  return user?.id ?? null;
}

/** True when `userId` is the house user (read-only; never creates the house). */
export async function isHouseUser(userId: string, db: Db = prisma): Promise<boolean> {
  return (await findHouseUserId(db)) === userId;
}

/** True when `storeId` is the house store. */
export async function isHouseStore(storeId: string): Promise<boolean> {
  return (await getHouse()).storeId === storeId;
}

/** True when `professionalId` is the house team profile. */
export async function isHouseTeam(professionalId: string): Promise<boolean> {
  return (await getHouse()).teamProfileId === professionalId;
}

/**
 * Throws 409 HOUSE_ACCOUNT when `userId` is the house user. Call before suspending, deleting, anonymising or
 * otherwise disabling a user: if the house user is not ACTIVE the whole catalogue disappears. Read-only.
 */
export async function assertNotHouseUser(userId: string, db: Db = prisma): Promise<void> {
  if (await isHouseUser(userId, db)) {
    throw new AppError('HOUSE_ACCOUNT', "This is Poday Wala's internal store account. It can't be suspended or deleted.", { statusCode: 409 });
  }
}
