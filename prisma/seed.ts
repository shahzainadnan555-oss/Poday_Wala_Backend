/**
 * Production-safe reference seed: `npm run db:seed` (or `node dist/seed.js` after `npm run build`).
 *
 * Creates whatever is MISSING and never overwrites existing rows (the owner may have edited names,
 * prices or settings in Admin): provinces, cities & areas, units, the 8 categories with every
 * subcategory, standard services, AI packages, app settings, the company's own internal "house"
 * records (house user, store "poday-wala-official" and team "Poday Wala", src/lib/house.ts - with a
 * whole-city delivery fee per open city only when the store has none) and - when SEED_ADMIN_EMAIL /
 * SEED_ADMIN_PASSWORD are set - the first admin account.
 *
 * Single-vendor: seller subscription plans and commission rules are no longer seeded. It contains NO
 * products, prices of goods or labour rates (sample data lives only in prisma/seed-demo.ts). Safe to run
 * repeatedly.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { env } from '../src/config/env';
import { hashPassword } from '../src/lib/auth/passwords';
import { prisma, Prisma, type PrismaClientInstance } from '../src/lib/db';
import { ensureHouse, type House } from '../src/lib/house';
import { logger } from '../src/lib/logger';
import { normalizePkMobile } from '../src/lib/phone';
import { getSetting, SETTING_DEFINITIONS, type SettingDefinition } from '../src/lib/settings';
import { applyPlantTaxonomy, PLANT_TAXONOMY } from './seed-data/plant-taxonomy';
import { AI_PACKAGES, CATEGORIES, CITIES, PROVINCES, SERVICES, slugify, UNITS } from './seed-data/reference';

/** Counts of rows created by {@link seedReference}. */
export interface ReferenceSeedSummary {
  provinces: number;
  cities: number;
  areas: number;
  units: number;
  categories: number;
  subcategories: number;
  services: number;
  aiPackages: number;
  settings: number;
  /** House ids when the house records were seeded (options.house), else null. */
  house: House | null;
  /** House delivery areas created (0 when the store already had some). */
  houseDeliveryAreas: number;
}

/** Delivery terms used for the house store when it has no delivery areas at all. */
const HOUSE_DEFAULT_ETA_DAYS = 3;

/**
 * The company's own house records (ensureHouse) plus a whole-city delivery area for every non-INACTIVE city,
 * ONLY when the house store has no delivery areas yet - so owner edits and the plant import's areas are never
 * overwritten. Fee = setting orders.defaultDeliveryFee (200). Idempotent.
 */
export async function seedHouse(db: PrismaClientInstance = prisma): Promise<{ house: House; deliveryAreas: number }> {
  const house = await ensureHouse(db);
  const existing = await db.supplierDeliveryArea.count({ where: { supplierId: house.storeId } });
  if (existing > 0) return { house, deliveryAreas: 0 };
  const fee = await getSetting('orders.defaultDeliveryFee');
  const cities = await db.city.findMany({ where: { status: { not: 'INACTIVE' } }, select: { id: true } });
  const created = await db.supplierDeliveryArea.createMany({
    data: cities.map((city) => ({ supplierId: house.storeId, cityId: city.id, areaId: null, deliveryFee: fee, etaDays: HOUSE_DEFAULT_ETA_DAYS })),
    skipDuplicates: true,
  });
  return { house, deliveryAreas: created.count };
}

function idMap<T extends { id: string }>(rows: T[], key: (row: T) => string): Map<string, string> {
  return new Map(rows.map((row) => [key(row), row.id]));
}

function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`Seed data error: ${what} not found`);
  return value;
}

/**
 * Creates all missing reference data. Idempotent and production-safe; used by tests after truncation.
 * `options.house` also creates the house records ({@link seedHouse}); `npm run db:seed` always passes it.
 * It is off by default only because tests/helpers resetDb() calls this after every truncation and tests
 * create the house explicitly with createHouse().
 */
export async function seedReference(db: PrismaClientInstance = prisma, options: { house?: boolean } = {}): Promise<ReferenceSeedSummary> {
  const summary: ReferenceSeedSummary = {
    provinces: 0,
    cities: 0,
    areas: 0,
    units: 0,
    categories: 0,
    subcategories: 0,
    services: 0,
    aiPackages: 0,
    settings: 0,
    house: null,
    houseDeliveryAreas: 0,
  };

  // Locations -------------------------------------------------------------------------------------
  summary.provinces = (await db.province.createMany({ data: [...PROVINCES], skipDuplicates: true })).count;
  const provinces = idMap(await db.province.findMany({ select: { id: true, code: true } }), (p) => p.code);

  summary.cities = (
    await db.city.createMany({
      data: CITIES.map((city) => ({
        provinceId: required(provinces.get(city.provinceCode), `province ${city.provinceCode}`),
        name: city.name,
        slug: city.slug,
        status: city.status,
        isPilot: city.isPilot,
        lat: city.lat,
        lng: city.lng,
        sortOrder: city.sortOrder,
      })),
      skipDuplicates: true,
    })
  ).count;
  const cities = idMap(await db.city.findMany({ select: { id: true, slug: true } }), (c) => c.slug);

  summary.areas = (
    await db.area.createMany({
      data: CITIES.flatMap((city) =>
        city.areas.map((name, index) => ({
          cityId: required(cities.get(city.slug), `city ${city.slug}`),
          name,
          slug: slugify(name),
          sortOrder: index + 1,
        })),
      ),
      skipDuplicates: true,
    })
  ).count;

  // Every named sector / society / neighbourhood of our cities from OpenStreetMap (owner decision 2026-11-25:
  // "add all locations of Pakistan" so "Use my location" can fill the area). After the hand-picked areas.
  const osmAreas = JSON.parse(readFileSync(resolve(process.cwd(), 'prisma', 'seed-data', 'pk-areas.json'), 'utf8')) as Record<
    string,
    Array<{ name: string; lat: number; lng: number }>
  >;
  summary.areas += (
    await db.area.createMany({
      data: Object.entries(osmAreas).flatMap(([citySlug, list]) => {
        const cityId = cities.get(citySlug);
        if (!cityId) return [];
        return list
          .filter((area) => slugify(area.name))
          .map((area, index) => ({ cityId, name: area.name, slug: slugify(area.name), lat: area.lat, lng: area.lng, sortOrder: 1000 + index }));
      }),
      skipDuplicates: true,
    })
  ).count;

  // Catalog ---------------------------------------------------------------------------------------
  summary.units = (await db.unit.createMany({ data: [...UNITS], skipDuplicates: true })).count;
  const units = idMap(await db.unit.findMany({ select: { id: true, code: true } }), (u) => u.code);

  summary.categories = (
    await db.category.createMany({
      data: CATEGORIES.map(({ subcategories: _subcategories, ...category }) => category),
      skipDuplicates: true,
    })
  ).count;
  const categories = idMap(await db.category.findMany({ select: { id: true, slug: true } }), (c) => c.slug);

  summary.subcategories = (
    await db.subcategory.createMany({
      data: CATEGORIES.flatMap((category) =>
        category.subcategories.map(([name, kind], index) => ({
          categoryId: required(categories.get(category.slug), `category ${category.slug}`),
          slug: slugify(name),
          name,
          kind,
          sortOrder: index + 1,
        })),
      ),
      skipDuplicates: true,
    })
  ).count;
  // Plant catalogue tree (sections + sub-sections, docs/plant-taxonomy.json) - idempotent.
  await applyPlantTaxonomy(db, PLANT_TAXONOMY);
  const subcategories = idMap(
    await db.subcategory.findMany({ select: { id: true, slug: true, categoryId: true } }),
    (s) => `${s.categoryId}:${s.slug}`,
  );

  summary.services = (
    await db.service.createMany({
      data: SERVICES.map((service, index) => {
        const categoryId = required(categories.get(service.category), `category ${service.category}`);
        return {
          categoryId,
          subcategoryId: service.subcategory
            ? required(subcategories.get(`${categoryId}:${slugify(service.subcategory)}`), `subcategory ${service.subcategory}`)
            : null,
          slug: slugify(service.name),
          name: service.name,
          description: service.description,
          defaultUnitId: required(units.get(service.unit), `unit ${service.unit}`),
          sortOrder: index + 1,
        };
      }),
      skipDuplicates: true,
    })
  ).count;

  // AI ------------------------------------------------------------------------------------------------
  summary.aiPackages = (await db.aiPackage.createMany({ data: [...AI_PACKAGES], skipDuplicates: true })).count;

  // Settings --------------------------------------------------------------------------------------
  summary.settings = (
    await db.appSetting.createMany({
      data: (Object.entries(SETTING_DEFINITIONS) as [string, SettingDefinition<unknown>][]).map(([key, definition]) => ({
        key,
        value: definition.default === null ? Prisma.JsonNull : (definition.default as Prisma.InputJsonValue),
        description: definition.description,
      })),
      skipDuplicates: true,
    })
  ).count;

  // House records (single-vendor) -------------------------------------------------------------------
  if (options.house) {
    const seeded = await seedHouse(db);
    summary.house = seeded.house;
    summary.houseDeliveryAreas = seeded.deliveryAreas;
  }

  return summary;
}

/**
 * Creates (or upgrades) the first admin from SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD (optional
 * SEED_ADMIN_PHONE, SEED_ADMIN_NAME): roles ADMIN + CUSTOMER, SUPER_ADMIN permission, email verified.
 * An existing account keeps its password unless it has none.
 */
export async function seedAdmin(db: PrismaClientInstance = prisma): Promise<'created' | 'updated' | 'skipped'> {
  const email = env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const password = env.SEED_ADMIN_PASSWORD;
  if (!email || !password) {
    logger.info('SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD not set - admin account not seeded');
    return 'skipped';
  }
  let phone: string | null = null;
  if (env.SEED_ADMIN_PHONE) {
    phone = normalizePkMobile(env.SEED_ADMIN_PHONE);
    if (!phone) throw new Error('SEED_ADMIN_PHONE is not a valid Pakistani mobile number');
  }
  const islamabad = await db.city.findUnique({ where: { slug: 'islamabad' }, select: { id: true } });
  const now = new Date();
  const existing = await db.user.findUnique({ where: { email } });

  if (!existing) {
    if (phone && (await db.user.findUnique({ where: { phone }, select: { id: true } }))) {
      throw new Error('SEED_ADMIN_PHONE already belongs to another account');
    }
    const passwordHash = await hashPassword(password);
    await db.user.create({
      data: {
        name: env.SEED_ADMIN_NAME?.trim() || 'Poday Wala Admin',
        email,
        emailVerifiedAt: now,
        phone,
        phoneVerifiedAt: phone ? now : null,
        passwordHash,
        passwordChangedAt: now,
        roles: ['ADMIN', 'CUSTOMER'],
        activeRole: 'ADMIN',
        adminPermissions: ['SUPER_ADMIN'],
        cityId: islamabad?.id ?? null,
        identities: {
          create: [
            { provider: 'EMAIL', providerUserId: email, email, verifiedAt: now },
            ...(phone ? [{ provider: 'PHONE' as const, providerUserId: phone, verifiedAt: now }] : []),
          ],
        },
      },
    });
    return 'created';
  }

  const roles = [...new Set([...existing.roles, 'ADMIN' as const, 'CUSTOMER' as const])];
  const adminPermissions = [...new Set([...existing.adminPermissions, 'SUPER_ADMIN' as const])];
  await db.user.update({
    where: { id: existing.id },
    data: {
      roles,
      adminPermissions,
      status: 'ACTIVE',
      emailVerifiedAt: existing.emailVerifiedAt ?? now,
      ...(existing.passwordHash ? {} : { passwordHash: await hashPassword(password), passwordChangedAt: now }),
    },
  });
  await db.authIdentity.upsert({
    where: { provider_providerUserId: { provider: 'EMAIL', providerUserId: email } },
    create: { userId: existing.id, provider: 'EMAIL', providerUserId: email, email, verifiedAt: now },
    update: {},
  });
  return 'updated';
}

async function main(): Promise<void> {
  const started = Date.now();
  const summary = await seedReference(prisma, { house: true });
  const admin = await seedAdmin(prisma);
  logger.info({ created: summary, admin, durationMs: Date.now() - started }, 'Reference seed complete');
  console.log(`Reference seed complete (created: ${JSON.stringify(summary)}; admin: ${admin}).`);
}

const isEntryPoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  main()
    .then(() => prisma.$disconnect())
    .catch(async (error: unknown) => {
      console.error(error);
      await prisma.$disconnect();
      process.exit(1);
    });
}
