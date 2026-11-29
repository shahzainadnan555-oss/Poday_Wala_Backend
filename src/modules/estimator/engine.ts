/**
 * Estimate engine - OWNER: ENGAGEMENT. ARCHITECTURE.md §2 rule 5: no invented prices.
 *
 * Every priced line has a real source:
 *   SUPPLIER_PRICE - the selected product's current price (and its supplier's delivery charges);
 *   RATE_CARD      - an active admin-managed RateCard for the city (a city-specific card wins over an
 *                    all-cities card; all-cities cards apply to ACTIVE cities only).
 * When a source is missing (no product chosen, product unavailable or not delivered to the city, a
 * quantity that cannot be derived from the product's unit/specs, no rate card) the line is LEFT OUT and
 * explained in `missing` - never replaced by a guessed number.
 *
 * Quantities & rounding (documented in docs/api/engagement.md):
 *   - material quantities for area / length / volume include the wastage allowance (setting
 *     estimator.wastagePercent), are converted to the product's unit (sq ft ↔ sq m, pieces from specs,
 *     bags / truckloads from specs), rounded UP to whole units for count-type units and then UP to the
 *     supplier's order grid (minOrderQty + k × stepQty) - exactly what checkout accepts;
 *   - counted items (plants, lights, sprinkler heads, kits, truckloads) get no wastage;
 *   - labour quantities are the measured quantity (no wastage), 3 decimals for area/length/volume units,
 *     whole numbers for counts; amount = round-half-up(rate × quantity), raised to the card's minCharge;
 *   - every amount is whole PKR; subtotal = Σ line amounts; total = subtotal (no tax, margin or
 *     contingency is ever added).
 */
import type { CityStatus, DeliveryChargeType, UnitDimension } from '../../lib/db';
import { formatPKR } from '../../lib/money';
import { lineDeliveryCharge, matchDeliveryArea, type DeliveryAreaRow } from '../suppliers/delivery';
import { ceilToGrid, lineAmount, quantityRulesOf, roundQty, unitAllowsDecimals } from '../suppliers/rules';
import { pieceLengthFt, piecesPerSqFt, readingText, unitVolumeCuFt, unitWeightKg, type SpecEntry } from './specs';
import { formatNumber, measureInUnit, MEASURE_UNIT_LABEL, type Measure, type MeasureKind } from './units';

export const ESTIMATE_DISCLAIMER =
  'Indicative estimate based on Poday Wala prices as listed and Poday Wala rate cards - the final price is in your Poday Wala quotation (after a site visit if needed).';

/** A product as the engine needs it (loaded by ./pricing.ts). */
export interface EngineProduct {
  id: string;
  name: string;
  price: number;
  unit: { code: string; label: string; shortLabel: string; dimension: UnitDimension };
  minOrderQty: number;
  stepQty: number;
  maxOrderQty: number | null;
  stockQuantity: number;
  trackInventory: boolean;
  deliveryChargeType: DeliveryChargeType;
  deliveryCharge: number;
  leadTimeDays: number;
  specs: SpecEntry[];
  categorySlug: string;
  subcategorySlug: string | null;
  isSample: boolean;
  /** Purchasable now (status, supplier, stock) and the reason when not. */
  available: boolean;
  availabilityMessage: string;
  supplier: { id: string; name: string; isSample: boolean; deliveryAreas: DeliveryAreaRow[] };
}

/** A resolved rate card. */
export interface EngineRateCard {
  id: string;
  key: string;
  label: string;
  rate: number;
  minCharge: number | null;
  notes: string | null;
  cityId: string | null;
  isSample: boolean;
  serviceId: string | null;
  categoryId: string | null;
  unit: { code: string; label: string; shortLabel: string; dimension: UnitDimension };
}

/** Everything the engine needs (no database access inside the engine). */
export interface EngineContext {
  city: { id: string; name: string; slug: string; status: CityStatus };
  area: { id: string; name: string } | null;
  wastagePercent: number;
  products: ReadonlyMap<string, EngineProduct>;
  rateCards: ReadonlyMap<string, EngineRateCard>;
}

/** A product slot of a calculator (where a product may be chosen and how it is quantified). */
export interface SlotConfig {
  key: 'main' | 'soil' | 'sprinkler' | 'plant';
  label: string;
  /** Measures the slot's quantity can be derived from, in order of preference. */
  bases: readonly MeasureKind[];
  /** Product locations allowed in the slot (category slug + subcategory slugs). */
  categories: ReadonlyArray<{ category: string; subcategories: readonly string[] }>;
  /** Typical bulk density for weight-priced loose materials (assumption, shown to the user). */
  densityKgPerCuFt?: number;
}

export type LineKind = 'MATERIAL' | 'DELIVERY' | 'LABOUR' | 'TRANSPORT';
export type LineSource = 'SUPPLIER_PRICE' | 'RATE_CARD';

export type SourceRefDTO =
  | { type: 'PRODUCT'; id: string; name: string; supplierId: string; supplierName: string }
  | { type: 'SUPPLIER_DELIVERY'; id: string; supplierName: string }
  | { type: 'RATE_CARD'; id: string; key: string; label: string; scope: 'CITY' | 'ALL_CITIES' };

/** One priced line. */
export interface EstimateLineDTO {
  key: string;
  kind: LineKind;
  label: string;
  quantity: number;
  /** Unit short label, e.g. "sq ft", "plant", "truckload", "delivery". */
  unit: string;
  /** Unit code, e.g. PER_SQ_FT ("DELIVERY" for delivery lines). */
  unitCode: string;
  /** Whole PKR per unit. */
  rate: number;
  /** Whole PKR. */
  amount: number;
  source: LineSource;
  sourceRef: SourceRefDTO;
  notes: string[];
  /** Comes from opt-in demo data - show a "Sample" label. */
  isSample: boolean;
}

export type MissingCode =
  | 'PRODUCT_NOT_SELECTED'
  | 'PRODUCT_UNAVAILABLE'
  | 'PRODUCT_NOT_DELIVERED'
  | 'PRODUCT_QUANTITY_UNKNOWN'
  | 'RATE_CARD_MISSING'
  | 'RATE_CARD_UNIT_UNSUPPORTED'
  | 'DELIVERY_FEE_UNKNOWN'
  | 'CITY_NOT_LIVE';

/** Something that could not be priced, with an explanation safe to show. */
export interface MissingItemDTO {
  code: MissingCode;
  item: string;
  message: string;
}

export type EstimateStatus = 'COMPLETE' | 'PARTIAL' | 'NO_PRICING_DATA';

/** Engine output (wrapped into the API result by ./service.ts). */
export interface EngineResult {
  lines: EstimateLineDTO[];
  missing: MissingItemDTO[];
  assumptions: string[];
  wastagePercent: number;
  breakdown: { materials: number; delivery: number; labour: number; transport: number };
  subtotal: number;
  total: number;
  status: EstimateStatus;
  containsSampleData: boolean;
}

type QuantityOutcome = { ok: true; quantity: number; note: string | null; measure: Measure } | { ok: false; reason: string };

const WASTAGE_KINDS: ReadonlySet<MeasureKind> = new Set(['AREA', 'LENGTH', 'VOLUME']);

/** Raw (unrounded) quantity of `product` for `measure`, or why it cannot be derived. */
export function productQuantity(measure: Measure, product: Pick<EngineProduct, 'unit' | 'specs'>, slot: Pick<SlotConfig, 'densityKgPerCuFt'>): QuantityOutcome {
  const code = product.unit.code;
  const v = measure.value;
  const unitText = product.unit.label.toLowerCase();
  switch (measure.kind) {
    case 'AREA': {
      const direct = measureInUnit(measure, code);
      if (direct !== null) return { ok: true, quantity: direct, note: null, measure };
      if (code === 'PER_PIECE') {
        const pps = piecesPerSqFt(product.specs);
        if (pps) return { ok: true, quantity: v * pps.value, note: `About ${readingText(pps.value)} pieces per sq ft (from "${pps.source}")`, measure };
        return { ok: false, reason: 'This product is sold per piece and its listing does not say how many pieces cover a square foot (add a "Size" or "Pieces per sq ft" spec).' };
      }
      return { ok: false, reason: `This product is sold ${unitText}, which cannot be worked out from an area.` };
    }
    case 'LENGTH': {
      const direct = measureInUnit(measure, code);
      if (direct !== null) return { ok: true, quantity: direct, note: null, measure };
      if (code === 'PER_PIECE') {
        const length = pieceLengthFt(product.specs);
        if (length) return { ok: true, quantity: v / length.value, note: `Each piece covers ${readingText(length.value)} ft (from "${length.source}")`, measure };
        return { ok: false, reason: 'This product is sold per piece and its listing does not state the length of one piece.' };
      }
      return { ok: false, reason: `This product is sold ${unitText}, which cannot be worked out from a length.` };
    }
    case 'VOLUME': {
      const direct = measureInUnit(measure, code);
      if (direct !== null) return { ok: true, quantity: direct, note: null, measure };
      if (code === 'PER_TRUCKLOAD' || code === 'PER_BAG') {
        const volume = unitVolumeCuFt(product.specs);
        if (volume) {
          return { ok: true, quantity: v / volume.value, note: `One ${product.unit.shortLabel} holds about ${readingText(volume.value)} cu ft (from "${volume.source}")`, measure };
        }
        if (code === 'PER_BAG' && slot.densityKgPerCuFt) {
          const weight = unitWeightKg(product.specs);
          if (weight) {
            return {
              ok: true,
              quantity: (v * slot.densityKgPerCuFt) / weight.value,
              note: `About ${readingText(slot.densityKgPerCuFt)} kg per cu ft; one bag weighs ${readingText(weight.value)} kg (from "${weight.source}")`,
              measure,
            };
          }
        }
        return { ok: false, reason: `This product is sold ${unitText} and its listing does not state how much one ${product.unit.shortLabel} holds.` };
      }
      if (code === 'PER_KG' && slot.densityKgPerCuFt) {
        return { ok: true, quantity: v * slot.densityKgPerCuFt, note: `About ${readingText(slot.densityKgPerCuFt)} kg per cu ft`, measure };
      }
      return { ok: false, reason: `This product is sold ${unitText}, which cannot be worked out from a volume.` };
    }
    default: {
      const direct = measureInUnit(measure, code);
      if (direct !== null) return { ok: true, quantity: direct, note: null, measure };
      return { ok: false, reason: `This product is sold ${unitText}, which does not match what this calculator counts (${MEASURE_UNIT_LABEL[measure.kind]}).` };
    }
  }
}

/** First measure the product can be quantified from. */
export function quantifyProduct(measures: readonly Measure[], product: Pick<EngineProduct, 'unit' | 'specs'>, slot: Pick<SlotConfig, 'densityKgPerCuFt'>): QuantityOutcome {
  let first: QuantityOutcome | null = null;
  for (const measure of measures) {
    const outcome = productQuantity(measure, product, slot);
    if (outcome.ok) return outcome;
    first ??= outcome;
  }
  return first ?? { ok: false, reason: 'Nothing to measure.' };
}

interface SupplierGroup {
  supplier: EngineProduct['supplier'];
  items: Array<{ product: EngineProduct; quantity: number; amount: number }>;
}

/** Collects lines for one estimate. */
export class EstimateBuilder {
  private readonly materialLines: EstimateLineDTO[] = [];
  private readonly rateLines: EstimateLineDTO[] = [];
  private readonly missingItems: MissingItemDTO[] = [];
  private readonly assumptionSet = new Set<string>();
  private readonly groups = new Map<string, SupplierGroup>();

  constructor(readonly ctx: EngineContext) {}

  missing(code: MissingCode, item: string, message: string): void {
    if (!this.missingItems.some((m) => m.code === code && m.item === item)) this.missingItems.push({ code, item, message });
  }

  assume(text: string): void {
    this.assumptionSet.add(text);
  }

  /** True when the selected product of a slot can be priced in this city (used for transport hints). */
  supplierDelivers(productId: string | null | undefined): boolean {
    const product = productId ? this.ctx.products.get(productId) : undefined;
    return Boolean(product && product.available && product.supplier.deliveryAreas.some((row) => row.cityId === this.ctx.city.id));
  }

  /** Adds a material line for the product chosen in `slot` (or explains why it is missing). */
  material(
    slot: SlotConfig,
    productId: string | null | undefined,
    measures: readonly Measure[],
    options: { label?: string; key?: string; optional?: boolean } = {},
  ): boolean {
    const itemLabel = options.label ?? slot.label;
    if (!productId) {
      if (!options.optional) this.missing('PRODUCT_NOT_SELECTED', itemLabel, `Choose a ${slot.label.toLowerCase()} product to include its Poday Wala price.`);
      return false;
    }
    const product = this.ctx.products.get(productId);
    if (!product) {
      this.missing('PRODUCT_UNAVAILABLE', itemLabel, 'The selected product is no longer listed.');
      return false;
    }
    if (!product.available) {
      this.missing('PRODUCT_UNAVAILABLE', product.name, `${product.name}: ${product.availabilityMessage} Choose another product to include material prices.`);
      return false;
    }
    if (!product.supplier.deliveryAreas.some((row) => row.cityId === this.ctx.city.id)) {
      this.missing('PRODUCT_NOT_DELIVERED', product.name, `Poday Wala does not deliver this product to ${this.ctx.city.name} yet. Choose a product that is delivered there.`);
      return false;
    }
    const wastage = this.ctx.wastagePercent;
    const adjusted = measures.map((m) => (WASTAGE_KINDS.has(m.kind) && wastage > 0 ? { kind: m.kind, value: m.value * (1 + wastage / 100) } : m));
    const outcome = quantifyProduct(adjusted, product, slot);
    if (!outcome.ok) {
      this.missing('PRODUCT_QUANTITY_UNKNOWN', product.name, `${product.name}: ${outcome.reason}`);
      return false;
    }
    const rules = quantityRulesOf(product, product.unit);
    const whole = rules.allowsDecimals ? roundQty(outcome.quantity) : Math.ceil(outcome.quantity - 1e-9);
    const quantity = ceilToGrid(Math.max(whole, Number.EPSILON), rules);
    const amount = lineAmount(product.price, quantity);

    const notes: string[] = [];
    if (WASTAGE_KINDS.has(outcome.measure.kind) && wastage > 0) {
      notes.push(`Includes ${formatNumber(wastage)}% wastage`);
      this.assume(`Material quantities for areas, lengths and volumes include a ${formatNumber(wastage)}% wastage allowance (cutting and breakage).`);
    }
    if (outcome.note) notes.push(outcome.note);
    if (slot.densityKgPerCuFt && outcome.note?.includes('kg per cu ft')) {
      this.assume(
        `Loose stone sold by weight assumes a typical bulk density of about ${readingText(slot.densityKgPerCuFt)} kg per cubic foot (about 1,600 kg per cubic metre); Poday Wala confirms the coverage in your quotation.`,
      );
    }
    if (quantity - whole > 1e-6) {
      notes.push(
        quantity <= rules.min + 1e-6
          ? `Raised to the minimum order of ${formatNumber(rules.min)} ${product.unit.shortLabel}`
          : `Rounded up to the order step of ${formatNumber(rules.step)} ${product.unit.shortLabel}`,
      );
    }
    if (quantity - outcome.quantity > 1e-6) this.assume("Quantities are rounded up to whole pieces, bags and truckloads and to each product's order step.");
    if (product.maxOrderQty !== null && quantity - product.maxOrderQty > 1e-6) {
      notes.push(`Poday Wala sells at most ${formatNumber(product.maxOrderQty)} ${product.unit.shortLabel} per order`);
    }
    if (product.trackInventory && quantity - product.stockQuantity > 1e-6) {
      notes.push(`Only ${formatNumber(product.stockQuantity)} ${product.unit.shortLabel} in stock right now`);
    }
    if (product.leadTimeDays > 0) notes.push(`Ready in about ${product.leadTimeDays} day${product.leadTimeDays === 1 ? '' : 's'}`);
    if (product.isSample) notes.push('Sample listing for testing');

    this.materialLines.push({
      key: options.key ?? `material:${slot.key}:${product.id}`,
      kind: 'MATERIAL',
      label: options.label ? `${options.label}: ${product.name}` : product.name,
      quantity,
      unit: product.unit.shortLabel,
      unitCode: product.unit.code,
      rate: product.price,
      amount,
      source: 'SUPPLIER_PRICE',
      sourceRef: { type: 'PRODUCT', id: product.id, name: product.name, supplierId: product.supplier.id, supplierName: product.supplier.name },
      notes,
      isSample: product.isSample,
    });
    const group = this.groups.get(product.supplier.id) ?? { supplier: product.supplier, items: [] };
    group.items.push({ product, quantity, amount });
    this.groups.set(product.supplier.id, group);
    return true;
  }

  /** Adds a labour / transport line from the city's rate card `key` (or explains why it is missing). */
  rateCard(key: string, label: string, measures: readonly Measure[], kind: 'LABOUR' | 'TRANSPORT', options: { notes?: string[] } = {}): boolean {
    const card = this.ctx.rateCards.get(key);
    if (!card) {
      this.missing('RATE_CARD_MISSING', label, `Not enough pricing data for ${label.toLowerCase()} in ${this.ctx.city.name} yet, so it is not included.`);
      return false;
    }
    let raw: number | null = null;
    for (const measure of measures) {
      raw = measureInUnit(measure, card.unit.code);
      if (raw !== null) break;
    }
    if (raw === null) {
      this.missing('RATE_CARD_UNIT_UNSUPPORTED', label, `The ${label.toLowerCase()} rate is set ${card.unit.label.toLowerCase()}, which this calculator cannot measure, so it is not included.`);
      return false;
    }
    const quantity = unitAllowsDecimals(card.unit.dimension) ? roundQty(raw) : Math.ceil(raw - 1e-9);
    const base = lineAmount(card.rate, quantity);
    const amount = card.minCharge !== null && base < card.minCharge ? card.minCharge : base;
    const notes = [...(options.notes ?? [])];
    if (amount > base) notes.push(`Minimum charge of ${formatPKR(card.minCharge ?? 0)} applies`);
    notes.push(card.cityId ? `Poday Wala rate for ${this.ctx.city.name}` : 'Poday Wala rate for all active cities');
    if (card.notes) notes.push(card.notes);
    this.rateLines.push({
      key: `rate:${card.key}`,
      kind,
      label,
      quantity,
      unit: card.unit.shortLabel,
      unitCode: card.unit.code,
      rate: card.rate,
      amount,
      source: 'RATE_CARD',
      sourceRef: { type: 'RATE_CARD', id: card.id, key: card.key, label: card.label, scope: card.cityId ? 'CITY' : 'ALL_CITIES' },
      notes,
      isSample: card.isSample,
    });
    this.assume("Labour, installation and transport use Poday Wala's indicative rate cards; the final price is in your Poday Wala quotation.");
    return true;
  }

  /** Delivery lines: per supplier, the area fee once (SUPPLIER_AREA_FEE lines) + per-line charges - as at checkout. */
  private deliveryLines(): EstimateLineDTO[] {
    const lines: EstimateLineDTO[] = [];
    const location = { cityId: this.ctx.city.id, areaId: this.ctx.area?.id ?? null };
    for (const group of this.groups.values()) {
      const supplierName = group.supplier.name;
      const match = matchDeliveryArea(group.supplier.deliveryAreas, location);
      const usesAreaFee = group.items.some((item) => item.product.deliveryChargeType === 'SUPPLIER_AREA_FEE');
      const perLine = group.items.reduce((sum, item) => sum + lineDeliveryCharge(item.product.deliveryChargeType, item.product.deliveryCharge, item.quantity), 0);
      const notes: string[] = [];
      let areaFee = 0;
      if (usesAreaFee) {
        if (match) {
          areaFee = match.deliveryFee;
          notes.push(areaFee === 0 ? `Free delivery to ${this.placeName()}` : `Delivery fee to ${this.placeName()}`);
        } else {
          this.missing(
            'DELIVERY_FEE_UNKNOWN',
            `Delivery from ${supplierName}`,
            this.ctx.area
              ? `${supplierName} does not list a delivery fee for ${this.ctx.area.name}, ${this.ctx.city.name}, so delivery is not included.`
              : `${supplierName}'s delivery fee depends on your area in ${this.ctx.city.name}. Choose your area to include it.`,
          );
          if (perLine === 0) continue;
          notes.push('Area delivery fee not included');
        }
      }
      if (perLine > 0) notes.push(`Includes ${formatPKR(perLine)} of per-item delivery charges`);
      if (!usesAreaFee && perLine === 0) notes.push('Free delivery');
      if (match) {
        notes.push(`Delivery in about ${match.etaDays} day${match.etaDays === 1 ? '' : 's'}`);
        const itemsTotal = group.items.reduce((sum, item) => sum + item.amount, 0);
        if (match.minOrderAmount !== null && itemsTotal < match.minOrderAmount) {
          notes.push(`${supplierName} requires a minimum order of ${formatPKR(match.minOrderAmount)} for this location`);
        }
      }
      const total = areaFee + perLine;
      lines.push({
        key: `delivery:${group.supplier.id}`,
        kind: 'DELIVERY',
        label: 'Delivery',
        quantity: 1,
        unit: 'delivery',
        unitCode: 'DELIVERY',
        rate: total,
        amount: total,
        source: 'SUPPLIER_PRICE',
        sourceRef: { type: 'SUPPLIER_DELIVERY', id: group.supplier.id, supplierName },
        notes,
        isSample: group.supplier.isSample,
      });
    }
    return lines;
  }

  private placeName(): string {
    return this.ctx.area ? `${this.ctx.area.name}, ${this.ctx.city.name}` : this.ctx.city.name;
  }

  /** Final lines, totals and status. */
  build(): EngineResult {
    if (this.ctx.city.status !== 'ACTIVE') {
      this.missing('CITY_NOT_LIVE', this.ctx.city.name, `Poday Wala is not live in ${this.ctx.city.name} yet, so there is little pricing data there.`);
    }
    const delivery = this.deliveryLines();
    const lines = [...this.materialLines, ...delivery, ...this.rateLines.filter((l) => l.kind === 'LABOUR'), ...this.rateLines.filter((l) => l.kind === 'TRANSPORT')];
    const sum = (kind: LineKind) => lines.filter((line) => line.kind === kind).reduce((total, line) => total + line.amount, 0);
    const breakdown = { materials: sum('MATERIAL'), delivery: sum('DELIVERY'), labour: sum('LABOUR'), transport: sum('TRANSPORT') };
    const subtotal = breakdown.materials + breakdown.delivery + breakdown.labour + breakdown.transport;
    const priced = lines.some((line) => line.kind !== 'DELIVERY');
    return {
      lines,
      missing: this.missingItems,
      assumptions: [...this.assumptionSet],
      wastagePercent: this.ctx.wastagePercent,
      breakdown,
      subtotal,
      total: subtotal,
      status: !priced ? 'NO_PRICING_DATA' : this.missingItems.length > 0 ? 'PARTIAL' : 'COMPLETE',
      containsSampleData: lines.some((line) => line.isSample),
    };
  }
}
