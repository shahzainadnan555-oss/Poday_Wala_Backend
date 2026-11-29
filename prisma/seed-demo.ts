/**
 * Opt-in DEMO seed for development / QA: `npm run db:seed:demo`. Refuses to run when NODE_ENV=production.
 *
 * Creates clearly labelled SAMPLE data (ARCHITECTURE.md §2 rule 5). Single-vendor: no sample suppliers or
 * professionals. ~21 non-plant sample products (pavers, tiles, groundwork, irrigation, structures, maintenance,
 * transport) in the Poday Wala HOUSE store (isDemo, descriptions start with "Sample listing for testing.";
 * real plants come from the plant import), DEMO rate cards for every estimator calculator, 2 sample customers
 * with verified (fictional) phones, sample staff (ops + a FIELD_TEAM crew lead linked to a TeamMember), 2 crew
 * members without a login and a few sample product reviews. Sample product photos are copied through the storage driver when the frontend's
 * licensed photo library is present (poday_wala_frontend/assets/photos/product[s]/); otherwise skipped.
 *
 * Re-runnable: rows are matched by stable keys and created only when missing. Runs the reference seed first.
 * Sample accounts sign in with email + password (see README "Demo accounts").
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { env } from '../src/config/env';
import { hashPassword } from '../src/lib/auth/passwords';
import { prisma, type AdminPermission, type PrismaClientInstance, type Role } from '../src/lib/db';
import { logger } from '../src/lib/logger';
import { normalizePkMobile } from '../src/lib/phone';
import { saveUpload } from '../src/modules/media/service';
import { slugify } from './seed-data/reference';
import {
  DEMO_CUSTOMERS,
  DEMO_EMAIL_DOMAIN,
  DEMO_FEATURED_PRODUCTS,
  DEMO_HOME_BANNERS,
  DEMO_PASSWORD,
  DEMO_PRODUCTS,
  DEMO_RATE_CARDS,
  DEMO_REVIEWS,
  DEMO_STAFF,
  DEMO_TEAM_MEMBERS,
} from './seed-data/demo';
import { seedReference } from './seed';

const SAMPLE_PREFIX = 'Sample listing for testing.';
const PHOTO_DIRS = ['products', 'product'].map((dir) => resolve(process.cwd(), '..', 'poday_wala_frontend', 'assets', 'photos', dir));

interface Lookups {
  cityId(slug: string): string;
  areaId(citySlug: string, areaSlug: string): string;
  categoryId(slug: string): string;
  subcategoryId(categorySlug: string, subcategorySlug: string): string;
  unitId(code: string): string;
  serviceId(slug: string): string;
}

async function loadLookups(db: PrismaClientInstance): Promise<Lookups> {
  const [cities, areas, categories, subcategories, units, services] = await Promise.all([
    db.city.findMany({ select: { id: true, slug: true } }),
    db.area.findMany({ select: { id: true, slug: true, cityId: true } }),
    db.category.findMany({ select: { id: true, slug: true } }),
    db.subcategory.findMany({ select: { id: true, slug: true, categoryId: true } }),
    db.unit.findMany({ select: { id: true, code: true } }),
    db.service.findMany({ select: { id: true, slug: true } }),
  ]);
  const pick = <T>(map: Map<string, T>, key: string, what: string): T => {
    const value = map.get(key);
    if (value === undefined) throw new Error(`Demo seed: ${what} "${key}" not found (run the reference seed first)`);
    return value;
  };
  const cityBySlug = new Map(cities.map((c) => [c.slug, c.id]));
  const areaByKey = new Map(areas.map((a) => [`${a.cityId}:${a.slug}`, a.id]));
  const categoryBySlug = new Map(categories.map((c) => [c.slug, c.id]));
  const subcategoryByKey = new Map(subcategories.map((s) => [`${s.categoryId}:${s.slug}`, s.id]));
  const unitByCode = new Map(units.map((u) => [u.code, u.id]));
  const serviceBySlug = new Map(services.map((s) => [s.slug, s.id]));
  const lookups: Lookups = {
    cityId: (slug) => pick(cityBySlug, slug, 'city'),
    areaId: (citySlug, areaSlug) => pick(areaByKey, `${lookups.cityId(citySlug)}:${areaSlug}`, 'area'),
    categoryId: (slug) => pick(categoryBySlug, slug, 'category'),
    subcategoryId: (categorySlug, subcategorySlug) => pick(subcategoryByKey, `${lookups.categoryId(categorySlug)}:${subcategorySlug}`, 'subcategory'),
    unitId: (code) => pick(unitByCode, code, 'unit'),
    serviceId: (slug) => pick(serviceBySlug, slug, 'service'),
  };
  return lookups;
}

async function ensureUser(
  db: PrismaClientInstance,
  input: { key: string; name: string; roles: Role[]; activeRole: Role; cityId: string; passwordHash: string; phone?: string; adminPermissions?: AdminPermission[] },
) {
  const email = `sample.${input.key}@${DEMO_EMAIL_DOMAIN}`;
  const existing = await db.user.findUnique({ where: { email } });
  if (existing) return existing;
  const now = new Date();
  return db.user.create({
    data: {
      name: input.name,
      email,
      emailVerifiedAt: now,
      phone: input.phone ?? null,
      phoneVerifiedAt: input.phone ? now : null,
      passwordHash: input.passwordHash,
      passwordChangedAt: now,
      roles: input.roles,
      activeRole: input.activeRole,
      adminPermissions: input.adminPermissions ?? [],
      cityId: input.cityId,
      identities: {
        create: [
          { provider: 'EMAIL', providerUserId: email, email, verifiedAt: now },
          ...(input.phone ? [{ provider: 'PHONE' as const, providerUserId: input.phone, verifiedAt: now }] : []),
        ],
      },
    },
  });
}

async function findPhoto(name: string): Promise<Buffer | null> {
  for (const dir of PHOTO_DIRS) {
    const file = join(dir, `${name}.jpg`);
    if (existsSync(file)) return readFile(file);
  }
  return null;
}

/** Summary of what the demo seed created on this run. */
export interface DemoSeedSummary {
  products: number;
  productImages: number;
  productImagesSkipped: number;
  rateCards: number;
  customers: number;
  reviews: number;
  /** Sample staff accounts (ADMIN). */
  staff: number;
  /** Sample crew members (TeamMember rows). */
  teamMembers: number;
  /** Home feed banners (CATALOG). */
  homeBanners: number;
  /** Sample products newly marked featured (CATALOG). */
  featuredProducts: number;
}

/** Seeds the sample data (idempotent). */
export async function seedDemo(db: PrismaClientInstance = prisma): Promise<DemoSeedSummary> {
  if (env.isProduction) throw new Error('The demo seed never runs in production (NODE_ENV=production).');
  const reference = await seedReference(db, { house: true });
  const house = reference.house;
  if (!house) throw new Error('Demo seed: the house records could not be created');
  const lookups = await loadLookups(db);
  const passwordHash = await hashPassword(DEMO_PASSWORD);
  const summary: DemoSeedSummary = {
    products: 0,
    productImages: 0,
    productImagesSkipped: 0,
    rateCards: 0,
    customers: 0,
    reviews: 0,
    staff: 0,
    teamMembers: 0,
    homeBanners: 0,
    featuredProducts: 0,
  };
  const now = new Date();

  // Products (+ sample photos) in the house store -------------------------------------------------------
  const owner = { supplierId: house.storeId, userId: house.userId };
  const productIds = new Map<string, string>();
  for (const demo of DEMO_PRODUCTS) {
    const slug = slugify(demo.name);
    let product = await db.product.findUnique({ where: { supplierId_slug: { supplierId: owner.supplierId, slug } } });
    if (!product) {
      product = await db.product.create({
        data: {
          supplierId: owner.supplierId,
          categoryId: lookups.categoryId(demo.category),
          subcategoryId: lookups.subcategoryId(demo.category, demo.subcategory),
          name: demo.name,
          slug,
          description: `${SAMPLE_PREFIX} ${demo.details}`,
          specs: demo.specs,
          unitId: lookups.unitId(demo.unit),
          price: demo.price,
          compareAtPrice: demo.compareAtPrice ?? null,
          minOrderQty: demo.minOrderQty ?? 1,
          stepQty: demo.stepQty ?? 1,
          maxOrderQty: demo.maxOrderQty ?? null,
          stockQuantity: demo.stockQuantity,
          trackInventory: true,
          status: 'ACTIVE',
          deliveryChargeType: demo.deliveryChargeType ?? 'SUPPLIER_AREA_FEE',
          leadTimeDays: demo.leadTimeDays,
          isDemo: true,
        },
      });
      await db.inventoryMovement.create({
        data: { productId: product.id, delta: demo.stockQuantity, balanceAfter: demo.stockQuantity, reason: 'RESTOCK', note: 'Sample opening stock', actorUserId: owner.userId },
      });
      summary.products += 1;
    }
    productIds.set(demo.name, product.id);

    if (demo.photo && (await db.productImage.count({ where: { productId: product.id } })) === 0) {
      const photo = await findPhoto(demo.photo);
      if (photo) {
        const media = await saveUpload({ ownerUserId: owner.userId, kind: 'PRODUCT_IMAGE', visibility: 'PUBLIC', buffer: photo });
        await db.productImage.create({ data: { productId: product.id, mediaId: media.id, sortOrder: 0, alt: `${demo.name} (sample photo)` } });
        summary.productImages += 1;
      } else {
        summary.productImagesSkipped += 1;
      }
    }
  }

  // Rate cards (source DEMO) ------------------------------------------------------------------------
  for (const card of DEMO_RATE_CARDS) {
    const cityId = card.city ? lookups.cityId(card.city) : null;
    const existing = await db.rateCard.findFirst({ where: { key: card.key, cityId, source: 'DEMO' }, select: { id: true } });
    if (existing) continue;
    await db.rateCard.create({
      data: {
        key: card.key,
        label: card.label,
        categoryId: card.category ? lookups.categoryId(card.category) : null,
        serviceId: card.service ? lookups.serviceId(card.service) : null,
        cityId,
        unitId: lookups.unitId(card.unit),
        rate: card.rate,
        minCharge: card.minCharge ?? null,
        notes: card.notes,
        source: 'DEMO',
      },
    });
    summary.rateCards += 1;
  }

  // Customers (+ addresses) -------------------------------------------------------------------------
  const customerIds = new Map<string, string>();
  for (const demo of DEMO_CUSTOMERS) {
    const phone = normalizePkMobile(demo.phone);
    if (!phone) throw new Error(`Demo seed: invalid sample phone ${demo.phone}`);
    const before = await db.user.count({ where: { email: `sample.${demo.key}@${DEMO_EMAIL_DOMAIN}` } });
    const user = await ensureUser(db, { key: demo.key, name: demo.name, roles: ['CUSTOMER'], activeRole: 'CUSTOMER', cityId: lookups.cityId(demo.city), passwordHash, phone });
    if (before === 0) summary.customers += 1;
    customerIds.set(demo.key, user.id);
    if ((await db.address.count({ where: { userId: user.id } })) === 0) {
      await db.address.create({
        data: {
          userId: user.id,
          label: 'Home (sample)',
          contactName: demo.name,
          contactPhone: phone,
          line1: demo.line1,
          areaId: lookups.areaId(demo.city, demo.area),
          cityId: lookups.cityId(demo.city),
          isDefault: true,
        },
      });
    }
  }

  // Staff (ADMIN + permissions) and crew (TeamMember) ----------------------------------------------------
  for (const demo of DEMO_STAFF) {
    const email = `sample.${demo.key}@${DEMO_EMAIL_DOMAIN}`;
    const before = await db.user.count({ where: { email } });
    const user = await ensureUser(db, {
      key: demo.key,
      name: demo.name,
      roles: ['ADMIN', 'CUSTOMER'],
      activeRole: 'ADMIN',
      cityId: lookups.cityId(demo.city),
      passwordHash,
      adminPermissions: demo.permissions,
      ...(demo.teamMember ? { phone: demo.teamMember.phone } : {}),
    });
    if (before === 0) summary.staff += 1;
    if (demo.teamMember && (await db.teamMember.count({ where: { userId: user.id } })) === 0) {
      await db.teamMember.create({
        data: { userId: user.id, name: demo.teamMember.name, phone: demo.teamMember.phone, roleTitle: demo.teamMember.roleTitle, cityId: lookups.cityId(demo.city), isDemo: true },
      });
      summary.teamMembers += 1;
    }
  }
  for (const demo of DEMO_TEAM_MEMBERS) {
    if ((await db.teamMember.count({ where: { name: demo.name, isDemo: true } })) > 0) continue;
    await db.teamMember.create({
      data: { name: demo.name, roleTitle: demo.roleTitle, cityId: lookups.cityId(demo.city), categoryIds: demo.categories.map((slug) => lookups.categoryId(slug)), isDemo: true },
    });
    summary.teamMembers += 1;
  }

  // Reviews (sample product reviews, not linked to real orders) + rating aggregates --------------------
  for (const demo of DEMO_REVIEWS) {
    const authorUserId = customerIds.get(demo.author);
    if (!authorUserId) throw new Error(`Demo seed: unknown review author ${demo.author}`);
    const productId = productIds.get(demo.product);
    if (!productId) throw new Error(`Demo seed: review target not found for "${demo.title}"`);
    const target = { targetType: 'PRODUCT' as const, productId };
    const existing = await db.review.findFirst({ where: { authorUserId, isDemo: true, title: demo.title, ...target }, select: { id: true } });
    if (existing) continue;
    await db.review.create({ data: { authorUserId, rating: demo.rating, title: demo.title, body: demo.body, status: 'PUBLISHED', isDemo: true, ...target } });
    summary.reviews += 1;
  }
  await refreshDemoRatings(db, [...productIds.values()]);

  // Home feed banners + curated "featured" sample products (CATALOG) ------------------------------
  for (const banner of DEMO_HOME_BANNERS) {
    if (await db.homeBanner.findFirst({ where: { title: banner.title }, select: { id: true } })) continue;
    await db.homeBanner.create({ data: { ...banner, audience: 'ALL', active: true, isSponsored: false } });
    summary.homeBanners += 1;
  }
  const featuredIds = DEMO_FEATURED_PRODUCTS.map((name) => productIds.get(name)).filter((id): id is string => id !== undefined);
  summary.featuredProducts = (
    await db.product.updateMany({ where: { id: { in: featuredIds }, isDemo: true, isFeatured: false }, data: { isFeatured: true } })
  ).count;

  return summary;
}

async function refreshDemoRatings(db: PrismaClientInstance, productIds: string[]): Promise<void> {
  const aggregate = async (where: { productId: string }) => {
    const result = await db.review.aggregate({ where: { ...where, status: 'PUBLISHED' }, _avg: { rating: true }, _count: { _all: true } });
    return { ratingAvg: Math.round((result._avg.rating ?? 0) * 10) / 10, ratingCount: result._count._all };
  };
  for (const id of productIds) await db.product.update({ where: { id }, data: await aggregate({ productId: id }) });
}

const isEntryPoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  if (env.isProduction) {
    console.error('Refusing to run the demo seed with NODE_ENV=production. Sample data is for development and QA only.');
    process.exit(1);
  }
  seedDemo(prisma)
    .then(async (summary) => {
      logger.info({ created: summary }, 'Demo seed complete');
      console.log(`Demo seed complete (created: ${JSON.stringify(summary)}). Sample accounts: sample.<key>@${DEMO_EMAIL_DOMAIN} / ${DEMO_PASSWORD}`);
      await prisma.$disconnect();
    })
    .catch(async (error: unknown) => {
      console.error(error);
      await prisma.$disconnect();
      process.exit(1);
    });
}
