/**
 * Estimator data loading - OWNER: ENGAGEMENT. Reads real prices only: supplier products (current price,
 * unit, specs, stock, delivery areas in the city) and active RateCards.
 *
 * Rate card precedence for a city: an active card for that city wins over an all-cities card (cityId
 * null); all-cities cards apply to ACTIVE cities only (schema: "null = all active cities"). Between
 * cards of the same scope, ADMIN cards win over DEMO cards, then the most recently updated.
 */
import { prisma, type CityStatus, type Db, type Prisma } from '../../lib/db';
import { badRequest } from '../../lib/errors';
import { productAvailability } from '../suppliers/rules';
import type { EngineProduct, EngineRateCard } from './engine';
import { readSpecs } from './specs';

/** Validated estimate location. */
export interface EstimateLocation {
  city: { id: string; name: string; slug: string; status: CityStatus };
  area: { id: string; name: string } | null;
}

/** Validates cityId (exists, not INACTIVE) and areaId (active area of the city). 400 otherwise. */
export async function resolveEstimateLocation(cityId: string, areaId: string | null | undefined, db: Db = prisma): Promise<EstimateLocation> {
  const city = await db.city.findUnique({ where: { id: cityId }, select: { id: true, name: true, slug: true, status: true } });
  if (!city || city.status === 'INACTIVE') {
    throw badRequest('Choose a city in Pakistan from the list.', { fields: { cityId: 'Choose a city from the list.' } });
  }
  if (!areaId) return { city, area: null };
  const area = await db.area.findUnique({ where: { id: areaId }, select: { id: true, name: true, cityId: true, active: true } });
  if (!area || !area.active) throw badRequest('Choose an area from the list.', { fields: { areaId: 'Choose an area from the list.' } });
  if (area.cityId !== city.id) throw badRequest('This area is not in the selected city.', { fields: { areaId: 'This area is not in the selected city.' } });
  return { city, area: { id: area.id, name: area.name } };
}

/** Rate cards for `keys` that apply in the city (one per key, see the module header). */
export async function loadRateCards(keys: readonly string[], city: { id: string; status: CityStatus }, db: Db = prisma): Promise<Map<string, EngineRateCard>> {
  if (keys.length === 0) return new Map();
  const rows = await db.rateCard.findMany({
    where: {
      key: { in: [...keys] },
      active: true,
      OR: [{ cityId: city.id }, ...(city.status === 'ACTIVE' ? [{ cityId: null }] : [])],
    },
    include: { unit: { select: { code: true, label: true, shortLabel: true, dimension: true } } },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
  });
  const rank = (row: (typeof rows)[number]) => (row.cityId ? 0 : 2) + (row.source === 'ADMIN' ? 0 : 1);
  const best = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const current = best.get(row.key);
    if (!current || rank(row) < rank(current)) best.set(row.key, row);
  }
  const result = new Map<string, EngineRateCard>();
  for (const [key, row] of best) {
    result.set(key, {
      id: row.id,
      key: row.key,
      label: row.label,
      rate: row.rate,
      minCharge: row.minCharge,
      notes: row.notes,
      cityId: row.cityId,
      isSample: row.source === 'DEMO',
      serviceId: row.serviceId,
      categoryId: row.categoryId,
      unit: row.unit,
    });
  }
  return result;
}

/** Product fields the engine needs, with the supplier's delivery areas in `cityId`. */
export function engineProductInclude(cityId: string) {
  return {
    unit: { select: { code: true, label: true, shortLabel: true, dimension: true } },
    category: { select: { slug: true, active: true } },
    subcategory: { select: { slug: true, parent: { select: { slug: true } } } },
    supplier: {
      select: {
        id: true,
        businessName: true,
        isDemo: true,
        verificationStatus: true,
        user: { select: { status: true } },
        deliveryAreas: {
          where: { cityId },
          select: { id: true, cityId: true, areaId: true, deliveryFee: true, minOrderAmount: true, etaDays: true, area: { select: { name: true } } },
        },
      },
    },
  } satisfies Prisma.ProductInclude;
}

type EngineProductRow = Prisma.ProductGetPayload<{ include: ReturnType<typeof engineProductInclude> }>;

/** Maps a loaded product row to the engine's shape (availability decided by COMMERCE's rules). */
export function toEngineProduct(row: EngineProductRow): EngineProduct {
  const availability = productAvailability(row);
  return {
    id: row.id,
    name: row.name,
    price: row.price,
    unit: row.unit,
    minOrderQty: row.minOrderQty,
    stepQty: row.stepQty,
    maxOrderQty: row.maxOrderQty,
    stockQuantity: row.stockQuantity,
    trackInventory: row.trackInventory,
    deliveryChargeType: row.deliveryChargeType,
    deliveryCharge: row.deliveryCharge,
    leadTimeDays: row.leadTimeDays,
    specs: readSpecs(row.specs),
    categorySlug: row.category.slug,
    // Section slug: a level-3 sub-section is matched by its level-2 section (calculator slots list sections).
    subcategorySlug: row.subcategory ? (row.subcategory.parent?.slug ?? row.subcategory.slug) : null,
    isSample: row.isDemo || row.supplier.isDemo,
    available: availability.purchasable,
    availabilityMessage: availability.message,
    supplier: {
      id: row.supplier.id,
      name: row.supplier.businessName,
      isSample: row.supplier.isDemo,
      deliveryAreas: row.supplier.deliveryAreas,
    },
  };
}

/** Loads products by id (any status - availability is reported by the engine). */
export async function loadProducts(ids: readonly string[], cityId: string, db: Db = prisma): Promise<Map<string, EngineProduct>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await db.product.findMany({ where: { id: { in: unique } }, include: engineProductInclude(cityId) });
  return new Map(rows.map((row) => [row.id, toEngineProduct(row)]));
}
