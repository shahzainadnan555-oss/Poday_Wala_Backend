/**
 * Plant catalogue import - lists the owner's plant range in the marketplace under the official
 * "Poday Wala" store.  Run: npm run db:seed:plants
 *
 * Data: prisma/seed-data/plant-catalog.json (one entry per plant: names incl. Urdu/Roman-Urdu aliases
 * so search finds them, botanical name, standard size, researched online market price with sources,
 * selling price = market price + markup).  Photos: ONLY the owner's Pixabay photos -
 * prisma/seed-data/pixabay-photos/<key>.jpg (manifest.json there; see prisma/apply-pixabay-photos.ts). The old
 * prisma/seed-data/plant-photos folder is kept on disk but no longer used (owner decision 2026-11-24).
 *
 * Idempotent: products are matched by slug inside the official store; re-running updates prices,
 * descriptions and specs, adds missing photos, and never touches other suppliers' listings or orders.
 * Prices are whole PKR (ARCHITECTURE §2). The store owner account has no password: the owner gets
 * access through "Forgot password" on PLANT_STORE_OWNER_EMAIL.
 *
 * Sizes: an entry may list `sizes` (Small / Medium / Large, each with its own price). They become the
 * product's size options (ProductVariant), matched by label on re-runs: prices and descriptions are updated,
 * sizes no longer listed are deactivated (never deleted - past orders keep their size snapshot), and the
 * product price is set to the lowest size price ("From Rs X"). Stock is not tracked for plants.
 *
 * Placement: first the plant tree from docs/plant-taxonomy.json is applied (sections + sub-sections, see
 * seed-data/plant-taxonomy.ts). `subcategory` is a section or sub-section slug of that tree (a few legacy slugs
 * such as "herbs-vegetables" are mapped onto it). Prefer the sub-section ("roses"); a section slug is accepted
 * (and counted as "placedInSectionOnly" in the summary) when no sub-section fits.
 *
 * Colours: an entry may list `colors` (palette names, e.g. ["Red", "Pink", "White", "Orange"]). They become the
 * product's colour options - the customer must pick one; the price does not depend on the colour. An entry
 * without `colors` clears them (the import is the source of truth for the official store's plants).
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { prisma, type PrismaClientInstance } from '../src/lib/db';
import { AppError } from '../src/lib/errors';
import { logger } from '../src/lib/logger';
import { saveUpload } from '../src/modules/media/service';
import { normalizeColorOptions, type ProductColorDTO } from '../src/modules/suppliers/colors';
import { applyVariantInputs } from '../src/modules/suppliers/variants';
import { applyPlantTaxonomy, LEGACY_PLANT_SLUG_ALIASES, loadPlantTaxonomy, type PlantTaxonomy } from './seed-data/plant-taxonomy';
import { loadPixabayManifest, pixabayPhotoFile } from './apply-pixabay-photos';
import { slugify } from './seed-data/reference';

interface PlantSource {
  url: string;
  seller?: string;
  pricePKR: number | null;
  size?: string;
  checked?: string;
}

export interface PlantEntry {
  key: string;
  name: string;
  /** Other names customers search for (Urdu script, Roman Urdu, English synonyms). */
  aka: string[];
  botanical?: string;
  /**
   * Where the plant is listed: a sub-section slug of docs/plant-taxonomy.json (preferred, e.g. "roses",
   * "citrus-plants") or a section slug (e.g. "bonsai", "fruit-plants"). Legacy "herbs-vegetables" → "herb-plants".
   */
  subcategory: string;
  /** Unit code, e.g. PER_PLANT or PER_PIECE (seed packets). */
  unit: string;
  /** Standard size / form the price is for. */
  size: string;
  /** Median online retail price in PKR found during research. */
  marketPrice: number;
  /** Selling price in PKR (market price + markup, rounded). */
  price: number;
  sources: PlantSource[];
  /** Short customer-facing description. */
  blurb: string;
  care?: { light?: string; water?: string; placement?: string };
  /** Optional size options; when present the customer picks one and pays that size's price. */
  sizes?: PlantSize[];
  /** Optional colours (palette names from docs/plant-taxonomy.json "colors", any case); the customer picks one. */
  colors?: string[];
}

/** One size option of a plant. */
export interface PlantSize {
  label: 'Small' | 'Medium' | 'Large' | 'Extra large';
  /** e.g. "8 inch pot, about 1 ft tall" */
  description: string;
  /** Selling price in whole PKR. */
  price: number;
}

const SIZE_ORDER: Record<PlantSize['label'], number> = { Small: 0, Medium: 1, Large: 2, 'Extra large': 3 };

/** Validates and orders a plant's sizes (Small → Large). Throws on bad data instead of importing it. */
function plantSizes(plant: PlantEntry): PlantSize[] {
  const sizes = plant.sizes ?? [];
  const seen = new Set<string>();
  for (const size of sizes) {
    if (!(size.label in SIZE_ORDER)) throw new Error(`Plant ${plant.key}: unknown size label ${String(size.label)}`);
    if (seen.has(size.label)) throw new Error(`Plant ${plant.key}: size ${size.label} listed twice`);
    seen.add(size.label);
    if (!Number.isInteger(size.price) || size.price <= 0) throw new Error(`Plant ${plant.key}: invalid price for size ${size.label}`);
    if (typeof size.description !== 'string') throw new Error(`Plant ${plant.key}: size ${size.label} needs a description`);
  }
  return [...sizes].sort((a, b) => SIZE_ORDER[a.label] - SIZE_ORDER[b.label]);
}

const STORE = {
  slug: 'poday-wala-official',
  businessName: 'Poday Wala',
  description:
    'The official Poday Wala plant store: indoor plants, flowering plants, fruit plants, herbs, vegetables, trees and palms - delivered across Pakistan.',
  city: 'islamabad',
  deliveryFee: 200, // owner decision 2026-11-24 (was 500)
  etaDays: 3,
};
const CATEGORY = 'plants-soft-landscaping';

function description(plant: PlantEntry, sizes: readonly PlantSize[], colors: readonly ProductColorDTO[]): string {
  const lines = [plant.blurb.trim()];
  lines.push(sizes.length > 0 ? `Available in ${sizes.length} size${sizes.length === 1 ? '' : 's'} - choose yours below.` : `Size: ${plant.size}.`);
  if (colors.length > 0) {
    const names = colors.map((color) => color.name);
    lines.push(`Colours: ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]} - choose one below.`);
  }
  if (plant.aka.length > 0) lines.push(`Also known as: ${plant.aka.join(', ')}.`);
  if (plant.botanical) lines.push(`Botanical name: ${plant.botanical}.`);
  return lines.join('\n\n');
}

/** Spec lines in the shape the product DTOs read ({ key, value } - see suppliers/dto.ts parseSpecs). */
function specs(plant: PlantEntry, sizes: readonly PlantSize[]): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> =
    sizes.length > 0 ? [{ key: 'Sizes', value: sizes.map((size) => `${size.label}: ${size.description}`).join(' · ') }] : [{ key: 'Size', value: plant.size }];
  if (plant.botanical) out.push({ key: 'Botanical name', value: plant.botanical });
  if (plant.care?.light) out.push({ key: 'Light', value: plant.care.light });
  if (plant.care?.water) out.push({ key: 'Watering', value: plant.care.water });
  if (plant.care?.placement) out.push({ key: 'Best for', value: plant.care.placement });
  return out;
}

async function ensureStore(db: PrismaClientInstance) {
  const ownerEmail = (process.env.PLANT_STORE_OWNER_EMAIL ?? 'store@podaywala.local').trim().toLowerCase();
  const city = await db.city.findUniqueOrThrow({ where: { slug: STORE.city } });
  const category = await db.category.findUniqueOrThrow({ where: { slug: CATEGORY } });
  const now = new Date();

  let user = await db.user.findUnique({ where: { email: ownerEmail } });
  if (!user) {
    user = await db.user.create({
      data: {
        name: 'Poday Wala Store',
        email: ownerEmail,
        emailVerifiedAt: now,
        roles: ['SUPPLIER', 'CUSTOMER'],
        activeRole: 'SUPPLIER',
        cityId: city.id,
        identities: { create: [{ provider: 'EMAIL', providerUserId: ownerEmail, email: ownerEmail, verifiedAt: now }] },
      },
    });
  }

  let store = await db.supplierProfile.findUnique({ where: { slug: STORE.slug } });
  if (!store) {
    store = await db.supplierProfile.create({
      data: {
        userId: user.id,
        businessName: STORE.businessName,
        slug: STORE.slug,
        description: STORE.description,
        cityId: city.id,
        verificationStatus: 'APPROVED',
        verifiedAt: now,
        categoryIds: [category.id],
      },
    });
  }

  // Delivery: all 11 launch cities (incl. coming-soon ones, so they work the day a city opens), flat fee (owner decision 2026-11-22).
  const cities = await db.city.findMany({ where: { status: { not: 'INACTIVE' } }, select: { id: true } });
  for (const c of cities) {
    const existing = await db.supplierDeliveryArea.findFirst({ where: { supplierId: store.id, cityId: c.id, areaId: null } });
    if (existing) {
      await db.supplierDeliveryArea.update({ where: { id: existing.id }, data: { deliveryFee: STORE.deliveryFee, etaDays: STORE.etaDays } });
    } else {
      await db.supplierDeliveryArea.create({ data: { supplierId: store.id, cityId: c.id, deliveryFee: STORE.deliveryFee, etaDays: STORE.etaDays } });
    }
  }
  return { store, ownerUserId: user.id, categoryId: category.id };
}

/** Validates a plant's colours against the shared palette (throws a plain Error naming the plant). */
function plantColors(plant: PlantEntry): ProductColorDTO[] {
  if (plant.colors === undefined) return [];
  if (!Array.isArray(plant.colors)) throw new Error(`Plant ${plant.key}: colors must be a list of colour names`);
  try {
    return normalizeColorOptions(plant.colors, 'colors');
  } catch (error) {
    throw new Error(`Plant ${plant.key}: ${error instanceof AppError ? error.message : String(error)}`, { cause: error });
  }
}

/** Taxonomy slugs a plant may be listed under → whether that node is a section with sub-sections. */
function placementSlugs(taxonomy: PlantTaxonomy): Map<string, { sectionWithChildren: boolean }> {
  const map = new Map<string, { sectionWithChildren: boolean }>();
  for (const section of taxonomy.sections) {
    map.set(section.slug, { sectionWithChildren: section.children.length > 0 });
    for (const child of section.children) map.set(child.slug, { sectionWithChildren: false });
  }
  return map;
}

export async function seedPlants(db: PrismaClientInstance = prisma, options: { catalogFile?: string } = {}) {
  const raw = await readFile(options.catalogFile ?? resolve(process.cwd(), 'prisma', 'seed-data', 'plant-catalog.json'), 'utf8');
  const plants = JSON.parse(raw) as PlantEntry[];
  const { store, ownerUserId, categoryId } = await ensureStore(db);
  const photos = await loadPixabayManifest();

  // The plant tree (sections + sub-sections) - idempotent; also applied by the reference seed for fresh installs.
  const taxonomy = await loadPlantTaxonomy();
  const taxonomySummary = await applyPlantTaxonomy(db, taxonomy);
  const allowed = placementSlugs(taxonomy);
  const subcategories = await db.subcategory.findMany({ where: { categoryId }, select: { id: true, slug: true } });
  const subBySlug = new Map(subcategories.map((s) => [s.slug, s.id]));
  const units = await db.unit.findMany({ select: { id: true, code: true } });
  const unitByCode = new Map(units.map((u) => [u.code, u.id]));

  const summary = {
    created: 0,
    updated: 0,
    photos: 0,
    sized: 0,
    colored: 0,
    placedInSectionOnly: [] as string[],
    missingPhotos: [] as string[],
    taxonomy: taxonomySummary,
  };
  for (const plant of plants) {
    const sizes = plantSizes(plant);
    const colors = plantColors(plant);
    if (sizes.length === 0 && (!Number.isInteger(plant.price) || plant.price <= 0)) throw new Error(`Plant ${plant.key}: invalid price`);
    const placement = LEGACY_PLANT_SLUG_ALIASES[plant.subcategory] ?? plant.subcategory;
    const node = allowed.get(placement);
    if (!node) {
      throw new Error(`Plant ${plant.key}: unknown subcategory "${plant.subcategory}" - use a section or sub-section slug from docs/plant-taxonomy.json`);
    }
    if (node.sectionWithChildren) summary.placedInSectionOnly.push(plant.key);
    const subcategoryId = subBySlug.get(placement);
    if (!subcategoryId) throw new Error(`Plant ${plant.key}: subcategory ${placement} is missing in the database`);
    const unitId = unitByCode.get(plant.unit);
    if (!unitId) throw new Error(`Plant ${plant.key}: unknown unit ${plant.unit}`);

    const slug = slugify(plant.name);
    const data = {
      categoryId,
      subcategoryId,
      name: plant.name,
      description: description(plant, sizes, colors),
      specs: specs(plant, sizes),
      colorOptions: colors.map((color) => ({ name: color.name, hex: color.hex })),
      unitId,
      // With sizes the listing price is the lowest size price ("From Rs X"); applyVariantInputs re-syncs it.
      price: sizes.length > 0 ? Math.min(...sizes.map((size) => size.price)) : plant.price,
      trackInventory: false,
      status: 'ACTIVE' as const,
      deliveryChargeType: 'SUPPLIER_AREA_FEE' as const,
      leadTimeDays: 2,
    };
    let product = await db.product.findUnique({ where: { supplierId_slug: { supplierId: store.id, slug } } });
    if (product) {
      product = await db.product.update({ where: { id: product.id }, data });
      summary.updated += 1;
    } else {
      product = await db.product.create({ data: { ...data, supplierId: store.id, slug } });
      summary.created += 1;
    }

    // Sizes: upsert by label, deactivate sizes no longer listed (an entry without sizes deactivates them all).
    const productId = product.id;
    const hasActiveSizes = (await db.productVariant.count({ where: { productId, active: true } })) > 0;
    if (sizes.length > 0 || hasActiveSizes) {
      await db.$transaction((tx) =>
        applyVariantInputs(
          tx,
          productId,
          sizes.map((size, index) => ({ label: size.label, description: size.description, price: size.price, compareAtPrice: null, isDefault: index === 0 })),
        ),
      );
      if (sizes.length > 0) summary.sized += 1;
    }
    if (colors.length > 0) summary.colored += 1;

    if ((await db.productImage.count({ where: { productId: product.id } })) === 0) {
      const file = pixabayPhotoFile(plant.key, photos);
      if (file) {
        const media = await saveUpload({ ownerUserId, kind: 'PRODUCT_IMAGE', visibility: 'PUBLIC', buffer: await readFile(file) });
        await db.productImage.create({ data: { productId: product.id, mediaId: media.id, sortOrder: 0, alt: plant.name } });
        summary.photos += 1;
      } else {
        summary.missingPhotos.push(plant.key);
      }
    }
  }
  // Re-check the superseded legacy sections now that plants may have moved out of them.
  const after = await applyPlantTaxonomy(db, taxonomy);
  summary.taxonomy.hidden.push(...after.hidden);
  return summary;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  seedPlants()
    .then((summary) => {
      logger.info(summary, 'Plant catalogue imported');
      return prisma.$disconnect();
    })
    .catch(async (error: unknown) => {
      logger.error({ err: error }, 'Plant catalogue import failed');
      await prisma.$disconnect();
      process.exit(1);
    });
}
