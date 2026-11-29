/**
 * Deterministic indicative estimate of an AI design - OWNER: AI.
 *
 * Business rules (ARCHITECTURE.md §2 rule 5/6): prices come only from supplier listings (Product.price) and
 * admin-managed RateCards; quantities come only from the dimensions the CUSTOMER entered (never from the
 * AI's guess of the area); anything we cannot price or measure is listed under `missing` instead of being
 * invented. The result is always labelled "Indicative estimate - not a quotation".
 *
 * Method (documented in `assumptions` of every estimate):
 *   1. Area A = totalAreaSqft, else lengthFt × widthFt. No area → status NEEDS_DIMENSIONS (no numbers).
 *   2. A is split into the design's zones (shares from the AI concept, normalised to 100 %; a fixed default
 *      split when the concept gave none).
 *   3. Area-priced materials (sq ft / sq m) cover their zone (shared equally by several materials in one
 *      zone) + wastage (`estimator.wastagePercent`), rounded up to the supplier's step and minimum order.
 *   4. Plants share the planting-bed area at standard spacing; lights, sprinkler heads, stepping stones,
 *      planters, drip kits and water features follow fixed density rules; other items are "to be measured".
 *   5. Labour/preparation/transport = RateCard rate × quantity (minimum charge applied).
 */
import { AI_LABELS, ZONE_LABELS, ZONES, isNoWork, type Zone } from './options';
import type { CandidateProduct, RateCardInfo } from './catalog';
import type { DesignDetails } from './schemas';
import { roundTo } from './util';

export const ESTIMATE_VERSION = 1;

export type EstimateStatus = 'COMPLETE' | 'PARTIAL' | 'NEEDS_DIMENSIONS' | 'NO_PRICING_DATA';
export type EstimateLineType = 'MATERIAL' | 'LABOUR' | 'TRANSPORT';

/** One priced line. */
export interface EstimateLine {
  type: EstimateLineType;
  description: string;
  productId: string | null;
  supplierName: string | null;
  rateCardKey: string | null;
  zone: Zone | null;
  quantity: number;
  unitLabel: string;
  unitPrice: number;
  total: number;
  /** How the quantity was derived (shown to the customer). */
  basis: string;
  isSample: boolean;
}

/** Stored as AiGeneration.estimate (and copied to Project.indicativeEstimate). */
export interface IndicativeEstimate {
  version: number;
  label: string;
  currency: 'PKR';
  status: EstimateStatus;
  cityName: string;
  areaSqft: number | null;
  areaSource: 'TOTAL_AREA' | 'LENGTH_X_WIDTH' | null;
  wastagePercent: number;
  zones: Array<{ zone: Zone; label: string; sharePercent: number; areaSqft: number }>;
  lines: EstimateLine[];
  subtotals: { materials: number; labour: number; transport: number };
  total: number;
  missing: Array<{ item: string; reason: string }>;
  assumptions: string[];
  usesSampleData: boolean;
  computedAt: string;
}

/** A recommended catalog material with its zone. */
export interface EstimateMaterialInput {
  product: CandidateProduct;
  zone: Zone;
}

/** A recommended plant (null product = not in the catalog). */
export interface EstimatePlantInput {
  product: CandidateProduct | null;
  name: string;
}

export interface EstimateInput {
  cityName: string;
  details: DesignDetails;
  zones: ReadonlyArray<{ zone: Zone; sharePercent: number }>;
  materials: readonly EstimateMaterialInput[];
  plants: readonly EstimatePlantInput[];
  rateCards: ReadonlyMap<string, RateCardInfo>;
  wastagePercent: number;
  now?: Date;
}

const SQFT_PER_SQM = 10.7639;

/** Planting density (sq ft of bed per plant) by plant subcategory. */
const PLANT_SPACING_SQFT: Record<string, number> = {
  trees: 64,
  shrubs: 9,
  hedges: 4,
  'flowering-plants': 4,
  'outdoor-plants': 9,
  'decorative-plants': 4,
  'hanging-plants': 9,
};
const DEFAULT_PLANT_SPACING_SQFT = 9;

const LIGHT_SUBCATEGORIES = new Set(['solar-lights', 'outdoor-lighting']);
const WATER_SUBCATEGORIES = new Set(['water-fountains', 'decorative-ponds', 'garden-waterfalls', 'water-features']);
const PAVER_CATEGORY = 'pavers-hard-landscaping';
const TILE_CATEGORY = 'outdoor-tiling-flooring';
const SURFACE_ZONES: ReadonlySet<Zone> = new Set<Zone>(['LAWN', 'PATHS', 'PATIO', 'DRIVEWAY', 'GRAVEL_DECOR']);

/** Customer-provided area (never the AI's estimate). */
export function customerArea(details: DesignDetails): { areaSqft: number | null; source: IndicativeEstimate['areaSource'] } {
  if (details.totalAreaSqft && details.totalAreaSqft > 0) return { areaSqft: roundTo(details.totalAreaSqft, 1), source: 'TOTAL_AREA' };
  const { lengthFt, widthFt } = details.dimensions;
  if (lengthFt && widthFt) return { areaSqft: roundTo(lengthFt * widthFt, 1), source: 'LENGTH_X_WIDTH' };
  return { areaSqft: null, source: null };
}

/** Fixed layout split used when the concept gave no zones (and by the dev simulator). */
export function defaultZoneSplit(details: DesignDetails): Array<{ zone: Zone; sharePercent: number }> {
  const weights = new Map<Zone, number>();
  const add = (zone: Zone, weight: number) => weights.set(zone, (weights.get(zone) ?? 0) + weight);
  const hardscapeHeavy = details.spaceType === 'rooftop' || details.spaceType === 'patio' || details.spaceType === 'seating_area';
  if (details.spaceType === 'driveway') add('DRIVEWAY', 60);
  if (details.grass !== 'none') add('LAWN', hardscapeHeavy ? 25 : 45);
  add('PLANTING_BEDS', hardscapeHeavy ? 30 : 25);
  if (details.paving === 'gravel') add('GRAVEL_DECOR', 15);
  else if (!isNoWork(details.paving) || details.paving === 'keep') add('PATHS', 15);
  if (!isNoWork(details.tiles) || details.tiles === 'keep' || hardscapeHeavy) add('PATIO', hardscapeHeavy ? 35 : 15);
  if (!isNoWork(details.waterFeatures) || details.waterFeatures === 'keep') add('WATER_FEATURE', 3);
  const total = [...weights.values()].reduce((a, b) => a + b, 0) || 1;
  return normalizeZones([...weights.entries()].map(([zone, weight]) => ({ zone, sharePercent: (weight / total) * 100 })));
}

/** Normalises zone shares to integers summing to 100 (largest remainder). */
export function normalizeZones(zones: ReadonlyArray<{ zone: Zone; sharePercent: number }>): Array<{ zone: Zone; sharePercent: number }> {
  const merged = new Map<Zone, number>();
  for (const z of zones) if (z.sharePercent > 0 && Number.isFinite(z.sharePercent)) merged.set(z.zone, (merged.get(z.zone) ?? 0) + z.sharePercent);
  const total = [...merged.values()].reduce((a, b) => a + b, 0);
  if (total <= 0) return [];
  const raw = [...merged.entries()].map(([zone, share]) => ({ zone, exact: (share / total) * 100 }));
  const result = raw.map((r) => ({ zone: r.zone, sharePercent: Math.floor(r.exact), fraction: r.exact - Math.floor(r.exact) }));
  let remainder = 100 - result.reduce((sum, r) => sum + r.sharePercent, 0);
  for (const r of [...result].sort((a, b) => b.fraction - a.fraction || ZONES.indexOf(a.zone) - ZONES.indexOf(b.zone))) {
    if (remainder <= 0) break;
    r.sharePercent += 1;
    remainder -= 1;
  }
  return result.filter((r) => r.sharePercent > 0).map(({ zone, sharePercent }) => ({ zone, sharePercent }));
}

/** Rounds a quantity up to the supplier's step and minimum order (2 decimals). */
export function orderableQuantity(raw: number, minOrderQty: number, stepQty: number): number {
  const min = minOrderQty > 0 ? minOrderQty : 0;
  const step = stepQty > 0 ? stepQty : 1;
  const target = Math.max(raw, min);
  const steps = Math.ceil(roundTo(target / step, 6));
  return roundTo(Math.max(steps * step, min), 2);
}

function lineTotal(quantity: number, unitPrice: number): number {
  return Math.round(quantity * unitPrice);
}

function fmt(value: number): string {
  return Number.isInteger(value) ? value.toLocaleString('en-US') : value.toLocaleString('en-US', { maximumFractionDigits: 1 });
}

/** Computes the indicative estimate (pure function - same input, same output). */
export function computeIndicativeEstimate(input: EstimateInput): IndicativeEstimate {
  const now = input.now ?? new Date();
  const { details } = input;
  const wastage = Math.max(0, input.wastagePercent);
  const { areaSqft, source } = customerArea(details);
  const missing: IndicativeEstimate['missing'] = [];
  const assumptions: string[] = [];
  const lines: EstimateLine[] = [];
  let usesSampleData = false;

  const base = {
    version: ESTIMATE_VERSION,
    label: AI_LABELS.estimate,
    currency: 'PKR' as const,
    cityName: input.cityName,
    areaSqft,
    areaSource: source,
    wastagePercent: wastage,
    computedAt: now.toISOString(),
  };

  const notInCatalog = input.plants.filter((p) => !p.product).map((p) => p.name);
  const notInCatalogNote = notInCatalog.length
    ? [{ item: `Plants not sold on Poday Wala yet: ${notInCatalog.slice(0, 8).join(', ')}`, reason: `${AI_LABELS.notInCatalog}, so they have no price here.` }]
    : [];

  if (!areaSqft) {
    return {
      ...base,
      status: 'NEEDS_DIMENSIONS',
      zones: [],
      lines: [],
      subtotals: { materials: 0, labour: 0, transport: 0 },
      total: 0,
      missing: [{ item: 'Garden size', reason: 'Add the length and width (or the total area) of your space to get an indicative estimate.' }, ...notInCatalogNote],
      assumptions: ['Quantities are only calculated from the measurements you enter - never from the photo.'],
      usesSampleData: false,
    };
  }

  // 1-2. Zones.
  const aiZones = normalizeZones(input.zones);
  const zoneSplit = aiZones.length ? aiZones : defaultZoneSplit(details);
  const zones = zoneSplit.map((z) => ({ zone: z.zone, label: ZONE_LABELS[z.zone], sharePercent: z.sharePercent, areaSqft: roundTo((areaSqft * z.sharePercent) / 100, 1) }));
  const zoneArea = (zone: Zone): number => zones.find((z) => z.zone === zone)?.areaSqft ?? 0;
  assumptions.push(`Garden size ${fmt(areaSqft)} sq ft (${source === 'TOTAL_AREA' ? 'total area you entered' : 'length × width you entered'}).`);
  assumptions.push(`Layout ${aiZones.length ? 'from the AI concept' : '(standard split)'}: ${zones.map((z) => `${z.label} ${z.sharePercent}%`).join(', ')}.`);

  // 3. Area-priced materials.
  const zonesWithWork = new Set<Zone>();
  const areaMaterials = input.materials.filter((m) => m.product.unitDimension === 'AREA' && (m.product.unitCode === 'PER_SQ_FT' || m.product.unitCode === 'PER_SQ_M'));
  const areaByZoneCount = new Map<Zone, number>();
  for (const m of areaMaterials) areaByZoneCount.set(m.zone, (areaByZoneCount.get(m.zone) ?? 0) + 1);
  const coveredArea = { paver: 0, tile: 0, sod: 0 };
  for (const m of areaMaterials) {
    const share = zoneArea(m.zone) / (areaByZoneCount.get(m.zone) ?? 1);
    if (share <= 0) {
      missing.push({ item: m.product.name, reason: `The design has no ${ZONE_LABELS[m.zone].toLowerCase()} area to cover.` });
      continue;
    }
    const sqft = share * (1 + wastage / 100);
    const rawQty = m.product.unitCode === 'PER_SQ_M' ? sqft / SQFT_PER_SQM : sqft;
    const quantity = orderableQuantity(rawQty, m.product.minOrderQty, m.product.stepQty);
    lines.push({
      type: 'MATERIAL',
      description: m.product.name,
      productId: m.product.id,
      supplierName: m.product.supplierName,
      rateCardKey: null,
      zone: m.zone,
      quantity,
      unitLabel: m.product.unitShortLabel,
      unitPrice: m.product.price,
      total: lineTotal(quantity, m.product.price),
      basis: `${fmt(roundTo(share, 1))} sq ft of ${ZONE_LABELS[m.zone].toLowerCase()} + ${wastage}% wastage`,
      isSample: m.product.isDemo,
    });
    usesSampleData ||= m.product.isDemo;
    zonesWithWork.add(m.zone);
    if (m.product.categorySlug === PAVER_CATEGORY) coveredArea.paver += share;
    else if (m.product.categorySlug === TILE_CATEGORY) coveredArea.tile += share;
    else if (m.product.subcategorySlug === 'lawn-grass' || m.product.subcategorySlug === 'artificial-grass') coveredArea.sod += share;
  }
  if (areaMaterials.length) assumptions.push(`Wastage allowance of ${wastage}% on paving, tiles and grass; quantities rounded up to each product's pack size.`);

  // 4a. Plants (catalog plants share the planting-bed area).
  const catalogPlants = input.plants.filter((p): p is { product: CandidateProduct; name: string } => p.product !== null && p.product.unitDimension === 'COUNT');
  const bedArea = zoneArea('PLANTING_BEDS');
  let plantCount = 0;
  if (catalogPlants.length) {
    if (bedArea <= 0) {
      missing.push({ item: 'Plant quantities', reason: 'The design has no planting-bed area, so plant numbers are decided on site.' });
    } else {
      const share = bedArea / catalogPlants.length;
      for (const plant of catalogPlants) {
        const spacing = PLANT_SPACING_SQFT[plant.product.subcategorySlug ?? ''] ?? DEFAULT_PLANT_SPACING_SQFT;
        const quantity = Math.min(500, orderableQuantity(Math.max(1, Math.floor(share / spacing)), plant.product.minOrderQty, plant.product.stepQty));
        plantCount += quantity;
        lines.push({
          type: 'MATERIAL',
          description: plant.product.name,
          productId: plant.product.id,
          supplierName: plant.product.supplierName,
          rateCardKey: null,
          zone: 'PLANTING_BEDS',
          quantity,
          unitLabel: plant.product.unitShortLabel,
          unitPrice: plant.product.price,
          total: lineTotal(quantity, plant.product.price),
          basis: `About one per ${spacing} sq ft of planting bed`,
          isSample: plant.product.isDemo,
        });
        usesSampleData ||= plant.product.isDemo;
      }
      zonesWithWork.add('PLANTING_BEDS');
      assumptions.push('Plant spacing: flowering plants and hedges about 2 ft apart, shrubs and palms about 3 ft, trees about 8 ft.');
    }
  }
  for (const plant of input.plants) {
    if (plant.product && plant.product.unitDimension !== 'COUNT') missing.push({ item: plant.product.name, reason: 'Quantity depends on the planting plan - Poday Wala confirms this in your quotation (after a site visit if needed).' });
  }
  missing.push(...notInCatalogNote);

  // 4b. Count-priced materials by fixed density rules.
  let lightCount = 0;
  let sprinklerCount = 0;
  const hardArea = zoneArea('PATHS') + zoneArea('PATIO');
  for (const m of input.materials) {
    const p = m.product;
    if (areaMaterials.includes(m)) continue;
    let rawQty: number | null = null;
    let basis = '';
    const sub = p.subcategorySlug ?? '';
    if (p.unitDimension === 'COUNT' && (p.unitCode === 'PER_PIECE' || p.unitCode === 'PER_PLANT')) {
      if (LIGHT_SUBCATEGORIES.has(sub)) {
        rawQty = hardArea > 0 ? Math.max(2, Math.ceil(hardArea / 50)) : Math.max(2, Math.ceil(areaSqft / 100));
        basis = hardArea > 0 ? 'About one light per 50 sq ft of paths and patio' : 'About one light per 100 sq ft of garden';
      } else if (sub === 'sprinkler-systems') {
        const lawn = zoneArea('LAWN');
        if (lawn > 0) {
          rawQty = Math.max(1, Math.ceil(lawn / 200));
          basis = 'About one sprinkler head per 200 sq ft of lawn';
        }
      } else if (WATER_SUBCATEGORIES.has(sub)) {
        rawQty = 1;
        basis = 'One water feature as in the design';
      } else if (sub === 'stepping-stones') {
        const paths = zoneArea('PATHS');
        if (paths > 0) {
          rawQty = Math.max(1, Math.ceil(paths / 4));
          basis = 'About one stepping stone per 4 sq ft of path';
        }
      } else if (sub === 'garden-planters' || sub === 'plant-pots') {
        const beds = zoneArea('PLANTING_BEDS');
        if (beds > 0 && (details.spaceType === 'rooftop' || details.spaceType === 'patio' || details.spaceType === 'seating_area')) {
          rawQty = Math.max(1, Math.ceil(beds / 16));
          basis = 'About one planter per 16 sq ft of planting area';
        }
      } else if (sub === 'drip-irrigation' && plantCount > 0) {
        rawQty = Math.max(1, Math.ceil(plantCount / 50));
        basis = 'One drip kit per 50 plants';
      } else if (sub === 'garden-seating' || sub === 'outdoor-furniture' || sub === 'garden-sculptures' || sub === 'raised-garden-beds') {
        rawQty = 1;
        basis = 'One, as shown in the design';
      }
    }
    if (rawQty === null) {
      missing.push({ item: p.name, reason: 'Quantity depends on measurements on site (for example length, depth or layout).' });
      continue;
    }
    const quantity = orderableQuantity(rawQty, p.minOrderQty, p.stepQty);
    if (LIGHT_SUBCATEGORIES.has(sub)) lightCount += quantity;
    if (sub === 'sprinkler-systems') sprinklerCount += quantity;
    lines.push({
      type: 'MATERIAL',
      description: p.name,
      productId: p.id,
      supplierName: p.supplierName,
      rateCardKey: null,
      zone: m.zone,
      quantity,
      unitLabel: p.unitShortLabel,
      unitPrice: p.price,
      total: lineTotal(quantity, p.price),
      basis,
      isSample: p.isDemo,
    });
    usesSampleData ||= p.isDemo;
    if (m.zone !== 'OTHER') zonesWithWork.add(m.zone);
  }

  // 5. Labour, preparation and transport from RateCards.
  if (details.grass === 'natural' || details.grass === 'artificial') {
    if (zoneArea('LAWN') > 0) zonesWithWork.add('LAWN');
  }
  if (details.paving === 'gravel' && zoneArea('GRAVEL_DECOR') > 0) zonesWithWork.add('GRAVEL_DECOR');
  const prepArea = [...zonesWithWork].filter((z) => SURFACE_ZONES.has(z)).reduce((sum, z) => sum + zoneArea(z), 0);
  const labour: Array<{ key: string; label: string; quantity: number; basis: 'AREA' | 'COUNT' | 'LOAD'; type: EstimateLineType; why: string }> = [];
  if (prepArea > 0) labour.push({ key: 'ground_leveling', label: 'Ground preparation & leveling', quantity: prepArea, basis: 'AREA', type: 'LABOUR', why: 'Area of new lawn, paths, patio and gravel' });
  const lawn = zonesWithWork.has('LAWN') ? zoneArea('LAWN') : 0;
  if (lawn > 0 && details.grass === 'natural') labour.push({ key: 'grass_installation', label: 'Lawn grass installation', quantity: lawn, basis: 'AREA', type: 'LABOUR', why: 'Lawn area' });
  if (lawn > 0 && details.grass === 'artificial') labour.push({ key: 'artificial_grass_installation', label: 'Artificial grass installation', quantity: lawn, basis: 'AREA', type: 'LABOUR', why: 'Lawn area' });
  if (coveredArea.paver > 0) labour.push({ key: 'paver_installation', label: 'Paver installation', quantity: coveredArea.paver, basis: 'AREA', type: 'LABOUR', why: 'Paved area' });
  if (coveredArea.tile > 0) labour.push({ key: 'tile_installation', label: 'Tile installation', quantity: coveredArea.tile, basis: 'AREA', type: 'LABOUR', why: 'Tiled area' });
  if (zonesWithWork.has('GRAVEL_DECOR')) labour.push({ key: 'decorative_stone_installation', label: 'Decorative stone laying', quantity: zoneArea('GRAVEL_DECOR'), basis: 'AREA', type: 'LABOUR', why: 'Gravel area' });
  if (plantCount > 0) labour.push({ key: 'plant_installation', label: 'Planting', quantity: plantCount, basis: 'COUNT', type: 'LABOUR', why: 'Number of plants' });
  if (lightCount > 0) labour.push({ key: 'light_installation', label: 'Light fixture installation', quantity: lightCount, basis: 'COUNT', type: 'LABOUR', why: 'Number of lights' });
  if (sprinklerCount > 0) labour.push({ key: 'sprinkler_installation', label: 'Sprinkler installation', quantity: sprinklerCount, basis: 'COUNT', type: 'LABOUR', why: 'Number of sprinkler points' });
  if (coveredArea.paver + coveredArea.tile + coveredArea.sod > 0) labour.push({ key: 'material_transport', label: 'Material transport', quantity: 1, basis: 'LOAD', type: 'TRANSPORT', why: 'One truckload within the city' });

  let usedRateCards = false;
  for (const item of labour) {
    const card = input.rateCards.get(item.key);
    if (!card) {
      missing.push({ item: item.label, reason: `No indicative rate for ${input.cityName} yet - Poday Wala confirms this in your quotation (after a site visit if needed).` });
      continue;
    }
    let quantity: number | null = null;
    if (item.basis === 'AREA') {
      if (card.unitCode === 'PER_SQ_FT') quantity = roundTo(item.quantity, 1);
      else if (card.unitCode === 'PER_SQ_M') quantity = roundTo(item.quantity / SQFT_PER_SQM, 2);
    } else if (item.basis === 'COUNT') {
      if (card.unitCode === 'PER_PIECE' || card.unitCode === 'PER_PLANT') quantity = item.quantity;
    } else if (card.unitCode === 'PER_TRUCKLOAD' || card.unitCode === 'PER_PROJECT') {
      quantity = 1;
    }
    if (quantity === null || quantity <= 0) {
      missing.push({ item: item.label, reason: `The indicative rate is set ${card.unitLabel.toLowerCase()}, which does not fit this design - Poday Wala confirms this in your quotation (after a site visit if needed).` });
      continue;
    }
    const total = Math.max(lineTotal(quantity, card.rate), card.minCharge ?? 0);
    lines.push({
      type: item.type,
      description: card.label,
      productId: null,
      supplierName: null,
      rateCardKey: card.key,
      zone: null,
      quantity,
      unitLabel: card.unitLabel.replace(/^Per /i, '').toLowerCase(),
      unitPrice: card.rate,
      total,
      basis: `${item.why}${card.minCharge && total === card.minCharge ? ` (minimum charge Rs ${card.minCharge.toLocaleString('en-US')})` : ''}`,
      isSample: card.source === 'DEMO',
    });
    usedRateCards = true;
    usesSampleData ||= card.source === 'DEMO';
  }
  if (zonesWithWork.has('WATER_FEATURE') || input.materials.some((m) => WATER_SUBCATEGORIES.has(m.product.subcategorySlug ?? ''))) {
    missing.push({ item: 'Water feature installation (plumbing and electrics)', reason: 'Poday Wala confirms this in your quotation (after a site visit).' });
  }
  missing.push({ item: 'Delivery charges', reason: 'Delivery fee is shown at checkout.' });

  if (usedRateCards) assumptions.push(`Labour, preparation and transport use Poday Wala indicative rates for ${input.cityName}.`);
  assumptions.push(`Poday Wala prices as listed on ${now.toISOString().slice(0, 10)}.`);
  if (usesSampleData) assumptions.push('Some prices are SAMPLE data for testing, not real market prices.');
  assumptions.push('Quantities are only calculated from the measurements you enter - never from the photo. Poday Wala measures on site before the final quotation.');

  const subtotals = {
    materials: lines.filter((l) => l.type === 'MATERIAL').reduce((s, l) => s + l.total, 0),
    labour: lines.filter((l) => l.type === 'LABOUR').reduce((s, l) => s + l.total, 0),
    transport: lines.filter((l) => l.type === 'TRANSPORT').reduce((s, l) => s + l.total, 0),
  };
  const total = subtotals.materials + subtotals.labour + subtotals.transport;
  const priced = lines.length > 0;
  const realMissing = missing.filter((m) => m.item !== 'Delivery charges');
  return {
    ...base,
    status: !priced ? 'NO_PRICING_DATA' : realMissing.length ? 'PARTIAL' : 'COMPLETE',
    zones,
    lines,
    subtotals,
    total,
    missing,
    assumptions,
    usesSampleData,
  };
}

/** One row of Project.materialsList (and of the "materials" section of the design screen). */
export interface MaterialsListItem {
  kind: 'MATERIAL' | 'PLANT';
  productId: string | null;
  name: string;
  quantity: number | null;
  unitLabel: string | null;
  unitPrice: number | null;
  lineTotal: number | null;
  supplierName: string | null;
  available: boolean;
  note: string | null;
}

/** Materials list snapshot (stored on the project when a design is converted). */
export interface MaterialsList {
  label: string;
  items: MaterialsListItem[];
}

/** Builds the materials list from the recommendations and the estimate lines. */
export function buildMaterialsList(
  materials: readonly EstimateMaterialInput[],
  plants: readonly EstimatePlantInput[],
  estimate: IndicativeEstimate | null,
): MaterialsList {
  const lineFor = (productId: string) => estimate?.lines.find((l) => l.type === 'MATERIAL' && l.productId === productId) ?? null;
  const items: MaterialsListItem[] = [];
  for (const p of plants) {
    if (!p.product) {
      items.push({ kind: 'PLANT', productId: null, name: p.name, quantity: null, unitLabel: null, unitPrice: null, lineTotal: null, supplierName: null, available: false, note: AI_LABELS.notInCatalog });
      continue;
    }
    const line = lineFor(p.product.id);
    items.push({
      kind: 'PLANT',
      productId: p.product.id,
      name: p.product.name,
      quantity: line?.quantity ?? null,
      unitLabel: p.product.unitShortLabel,
      unitPrice: p.product.price,
      lineTotal: line?.total ?? null,
      supplierName: p.product.supplierName,
      available: true,
      note: line ? null : 'Quantity to be confirmed',
    });
  }
  for (const m of materials) {
    const line = lineFor(m.product.id);
    items.push({
      kind: 'MATERIAL',
      productId: m.product.id,
      name: m.product.name,
      quantity: line?.quantity ?? null,
      unitLabel: m.product.unitShortLabel,
      unitPrice: m.product.price,
      lineTotal: line?.total ?? null,
      supplierName: m.product.supplierName,
      available: true,
      note: line ? null : 'Quantity to be confirmed',
    });
  }
  return { label: 'Materials suggested by the AI designer (indicative)', items };
}
