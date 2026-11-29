/**
 * Real catalog data for the AI designer - OWNER: AI (business rule 5: AI may only recommend products that
 * exist in our catalog; prices come from suppliers, labour rates from admin-managed RateCards).
 *
 * - `loadCatalogCandidates(cityId, details)`: PURCHASABLE products delivered in the session city (same rule
 *   as the marketplace - src/modules/catalog/purchasable.ts), filtered to the categories/subcategories that
 *   are relevant to the customer's brief, at most 8 per subcategory and 160 in total (enum limits of
 *   Structured Outputs, openai.md §12.4). Each gets a short ref (P01 plants, M01 materials).
 * - `loadServiceCandidates()`: active standard services (refs S01…).
 * - `loadRateCards(cityId)`: active RateCards, the city-specific card winning over the all-cities card.
 */
import { prisma, type RateSource, type UnitDimension } from '../../lib/db';
import { purchasableProductWhere } from '../catalog/purchasable';
import { isNoWork, type CategorySlug } from './options';
import type { DesignDetails } from './schemas';

/** Subcategories whose products are plants (quantities by planting density). */
/**
 * Plant SECTIONS (level-2 subcategories). Products filed under a level-3 sub-section (e.g. "Roses") are matched
 * by their section ("flowering-plants") - see sectionSlugOf.
 */
export const PLANT_SUBCATEGORIES: ReadonlySet<string> = new Set([
  'trees',
  'shrubs',
  'hedges',
  'flowering-plants',
  'outdoor-plants',
  'decorative-plants',
  'hanging-plants',
  'palms',
  'climbers-creepers',
  'succulents-cacti',
  'fruit-plants',
  'grass-ground-covers',
]);

/** Section slug of a product's subcategory: the parent section for a level-3 sub-section, else its own slug. */
export function sectionSlugOf(subcategory: { slug: string; parent?: { slug: string } | null } | null | undefined): string | null {
  return subcategory ? (subcategory.parent?.slug ?? subcategory.slug) : null;
}

/** A purchasable catalog product offered to the model. */
export interface CandidateProduct {
  ref: string;
  id: string;
  name: string;
  price: number;
  unitCode: string;
  unitLabel: string;
  unitShortLabel: string;
  unitDimension: UnitDimension;
  categorySlug: string;
  subcategorySlug: string | null;
  subcategoryName: string | null;
  minOrderQty: number;
  stepQty: number;
  supplierId: string;
  supplierName: string;
  isDemo: boolean;
  kind: 'PLANT' | 'MATERIAL';
}

/** A standard service offered to the model (tasks). */
export interface CandidateService {
  ref: string;
  id: string;
  name: string;
  categoryId: string;
  categorySlug: string;
}

/** Candidate lists for one request. */
export interface CatalogCandidates {
  plants: CandidateProduct[];
  materials: CandidateProduct[];
  byRef: Map<string, CandidateProduct>;
  byId: Map<string, CandidateProduct>;
}

const PER_SUBCATEGORY = 8;
const MAX_CANDIDATES = 160;

/** Which categories and subcategories are relevant for this brief. */
export function relevantCatalogScope(details: DesignDetails): { categories: CategorySlug[]; subcategories: string[] } {
  const categories = new Set<CategorySlug>(['plants-soft-landscaping', 'irrigation-water-features', 'outdoor-structures-decor', 'groundwork-leveling']);
  const subs = new Set<string>([...PLANT_SUBCATEGORIES, 'soil', 'compost', 'mulch', 'fertilizers', 'plant-pots', 'garden-planters', 'vertical-gardens', 'green-walls', 'flower-beds']);

  if (details.grass === 'natural') subs.add('lawn-grass');
  if (details.grass === 'artificial') subs.add('artificial-grass');
  if (details.grass === 'natural') subs.add('sprinkler-systems');
  subs.add('drip-irrigation');
  subs.add('garden-watering-systems');

  switch (details.paving) {
    case 'interlocking_pavers':
      categories.add('pavers-hard-landscaping');
      ['interlocking-pavers', 'decorative-pavers', 'edging', 'borders'].forEach((s) => subs.add(s));
      break;
    case 'concrete_pavers':
      categories.add('pavers-hard-landscaping');
      ['concrete-pavers', 'decorative-pavers', 'edging', 'borders'].forEach((s) => subs.add(s));
      break;
    case 'natural_stone':
      categories.add('pavers-hard-landscaping');
      ['natural-stone-paving', 'edging', 'borders'].forEach((s) => subs.add(s));
      break;
    case 'stepping_stones':
      categories.add('pavers-hard-landscaping');
      subs.add('stepping-stones');
      break;
    case 'gravel':
      subs.add('decorative-stones');
      break;
    default:
      break;
  }
  if (details.spaceType === 'driveway' && !isNoWork(details.paving)) {
    categories.add('pavers-hard-landscaping');
    ['concrete-pavers', 'interlocking-pavers'].forEach((s) => subs.add(s));
  }

  if (!isNoWork(details.tiles)) {
    categories.add('outdoor-tiling-flooring');
    const tileSubs: Record<string, string[]> = {
      porcelain: ['porcelain-tiles', 'outdoor-floor-tiles', 'patio-tiles', 'rooftop-flooring'],
      ceramic: ['ceramic-tiles', 'outdoor-floor-tiles', 'patio-tiles'],
      anti_slip: ['anti-slip-tiles', 'poolside-tiles', 'rooftop-flooring', 'outdoor-stairs'],
      natural_stone: ['natural-stone-flooring', 'patio-tiles'],
    };
    (tileSubs[details.tiles] ?? []).forEach((s) => subs.add(s));
  }

  if (details.lighting === 'solar_lights') subs.add('solar-lights');
  else if (!isNoWork(details.lighting)) ['outdoor-lighting', 'solar-lights'].forEach((s) => subs.add(s));

  const water: Record<string, string[]> = {
    fountain: ['water-fountains', 'water-features'],
    pond: ['decorative-ponds', 'water-features'],
    waterfall: ['garden-waterfalls', 'water-features'],
  };
  (water[details.waterFeatures] ?? []).forEach((s) => subs.add(s));

  ['garden-seating', 'outdoor-furniture', 'pergolas', 'gazebos', 'trellises', 'garden-sculptures', 'garden-decoration', 'decorative-stones'].forEach((s) => subs.add(s));
  if (details.plantPreferences.includes('herbs_vegetables')) subs.add('raised-garden-beds');

  return { categories: [...categories], subcategories: [...subs] };
}

/** Loads the purchasable candidates for a city and brief (see module comment). */
export async function loadCatalogCandidates(cityId: string, details: DesignDetails): Promise<CatalogCandidates> {
  const scope = relevantCatalogScope(details);
  const rows = await prisma.product.findMany({
    where: {
      AND: [
        purchasableProductWhere({ location: { cityId, areaId: null } }),
        { category: { slug: { in: scope.categories } } },
        { OR: [{ subcategory: { slug: { in: scope.subcategories } } }, { subcategory: { parent: { slug: { in: scope.subcategories } } } }, { subcategoryId: null }] },
      ],
    },
    select: {
      id: true,
      name: true,
      price: true,
      minOrderQty: true,
      stepQty: true,
      isDemo: true,
      unit: { select: { code: true, label: true, shortLabel: true, dimension: true } },
      category: { select: { slug: true } },
      subcategory: { select: { slug: true, name: true, parent: { select: { slug: true } } } },
      supplier: { select: { id: true, businessName: true } },
    },
    orderBy: [{ isFeatured: 'desc' }, { soldCount: 'desc' }, { ratingAvg: 'desc' }, { price: 'asc' }, { id: 'asc' }],
    take: 800,
  });

  const perGroup = new Map<string, number>();
  const plants: CandidateProduct[] = [];
  const materials: CandidateProduct[] = [];
  for (const row of rows) {
    if (plants.length + materials.length >= MAX_CANDIDATES) break;
    const group = `${row.category.slug}/${row.subcategory?.slug ?? '-'}`;
    const used = perGroup.get(group) ?? 0;
    if (used >= PER_SUBCATEGORY) continue;
    perGroup.set(group, used + 1);
    const section = sectionSlugOf(row.subcategory);
    const kind: CandidateProduct['kind'] = section && PLANT_SUBCATEGORIES.has(section) ? 'PLANT' : 'MATERIAL';
    const list = kind === 'PLANT' ? plants : materials;
    list.push({
      ref: `${kind === 'PLANT' ? 'P' : 'M'}${String(list.length + 1).padStart(2, '0')}`,
      id: row.id,
      name: row.name,
      price: row.price,
      unitCode: row.unit.code,
      unitLabel: row.unit.label,
      unitShortLabel: row.unit.shortLabel,
      unitDimension: row.unit.dimension,
      categorySlug: row.category.slug,
      subcategorySlug: section,
      subcategoryName: row.subcategory?.name ?? null,
      minOrderQty: row.minOrderQty,
      stepQty: row.stepQty,
      supplierId: row.supplier.id,
      supplierName: row.supplier.businessName,
      isDemo: row.isDemo,
      kind,
    });
  }
  const all = [...plants, ...materials];
  return { plants, materials, byRef: new Map(all.map((c) => [c.ref, c])), byId: new Map(all.map((c) => [c.id, c])) };
}

/** Loads the active standard services with short refs. */
export async function loadServiceCandidates(): Promise<{ services: CandidateService[]; byRef: Map<string, CandidateService> }> {
  const rows = await prisma.service.findMany({
    where: { active: true, category: { active: true } },
    select: { id: true, name: true, categoryId: true, category: { select: { slug: true, sortOrder: true } }, sortOrder: true },
    orderBy: [{ category: { sortOrder: 'asc' } }, { sortOrder: 'asc' }, { name: 'asc' }],
    take: 200,
  });
  const services = rows.map((row, index) => ({
    ref: `S${String(index + 1).padStart(2, '0')}`,
    id: row.id,
    name: row.name,
    categoryId: row.categoryId,
    categorySlug: row.category.slug,
  }));
  return { services, byRef: new Map(services.map((s) => [s.ref, s])) };
}

/** An admin-managed indicative rate. */
export interface RateCardInfo {
  key: string;
  label: string;
  rate: number;
  minCharge: number | null;
  unitCode: string;
  unitLabel: string;
  isCitySpecific: boolean;
  source: RateSource;
}

/** Active RateCards for a city: the city-specific card wins over the all-cities card (README "Rate card keys"). */
export async function loadRateCards(cityId: string): Promise<Map<string, RateCardInfo>> {
  const rows = await prisma.rateCard.findMany({
    where: { active: true, OR: [{ cityId }, { cityId: null }] },
    select: { key: true, label: true, rate: true, minCharge: true, cityId: true, source: true, unit: { select: { code: true, label: true } } },
    orderBy: [{ updatedAt: 'desc' }],
  });
  const map = new Map<string, RateCardInfo>();
  for (const row of rows) {
    const existing = map.get(row.key);
    const isCitySpecific = row.cityId !== null;
    if (existing && (existing.isCitySpecific || !isCitySpecific)) continue;
    map.set(row.key, {
      key: row.key,
      label: row.label,
      rate: row.rate,
      minCharge: row.minCharge,
      unitCode: row.unit.code,
      unitLabel: row.unit.label,
      isCitySpecific,
      source: row.source,
    });
  }
  return map;
}

/** Catalog-derived names for the image prompt (plants matching the brief first; no supplier names, no prices). */
export function promptNamesFromCandidates(candidates: CatalogCandidates, details: DesignDetails): { plantNames: string[]; materialNames: string[] } {
  const clean = (name: string) =>
    name
      .replace(/\([^)]*\)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const preferredSubs = new Set<string>();
  for (const pref of details.plantPreferences) {
    if (pref === 'flowering' || pref === 'roses' || pref === 'climbers') preferredSubs.add('flowering-plants');
    if (pref === 'shade_trees' || pref === 'fruit_trees') preferredSubs.add('trees');
    if (pref === 'hedges') preferredSubs.add('hedges');
    if (pref === 'palms' || pref === 'low_water_plants' || pref === 'succulents') preferredSubs.add('outdoor-plants');
    if (pref === 'palms') preferredSubs.add('palms');
    if (pref === 'succulents' || pref === 'low_water_plants') preferredSubs.add('succulents-cacti');
    if (pref === 'climbers') preferredSubs.add('climbers-creepers');
    if (pref === 'fruit_trees') preferredSubs.add('fruit-plants');
  }
  const plants = [...candidates.plants].sort((a, b) => Number(preferredSubs.has(b.subcategorySlug ?? '')) - Number(preferredSubs.has(a.subcategorySlug ?? '')));
  // Only the surfaces the customer asked for (never e.g. gravel when they chose pavers).
  const surfaceSubs = new Set<string>();
  if (details.grass === 'natural') surfaceSubs.add('lawn-grass');
  if (details.grass === 'artificial') surfaceSubs.add('artificial-grass');
  const pavingSubs: Record<string, string[]> = {
    interlocking_pavers: ['interlocking-pavers'],
    concrete_pavers: ['concrete-pavers'],
    natural_stone: ['natural-stone-paving'],
    stepping_stones: ['stepping-stones'],
    gravel: ['decorative-stones'],
  };
  (pavingSubs[details.paving] ?? []).forEach((s) => surfaceSubs.add(s));
  const tileSubs: Record<string, string[]> = {
    porcelain: ['porcelain-tiles'],
    ceramic: ['ceramic-tiles'],
    anti_slip: ['anti-slip-tiles'],
    natural_stone: ['natural-stone-flooring'],
  };
  (tileSubs[details.tiles] ?? []).forEach((s) => surfaceSubs.add(s));
  if (details.style === 'zen' || details.style === 'mediterranean' || details.style === 'low_water') surfaceSubs.add('decorative-stones');
  const materials = candidates.materials.filter((m) => m.subcategorySlug && surfaceSubs.has(m.subcategorySlug));
  const unique = (names: string[]) => [...new Set(names.map(clean).filter(Boolean))];
  return { plantNames: unique(plants.map((p) => p.name)).slice(0, 6), materialNames: unique(materials.map((m) => m.name)).slice(0, 4) };
}
