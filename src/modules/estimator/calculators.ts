/**
 * Estimator calculators - OWNER: ENGAGEMENT.
 *
 * Each calculator declares (1) its form for GET /estimator/calculators (inputs, product slots, rate
 * cards used), (2) a zod schema for `inputs`, and (3) how it turns inputs into measured quantities that
 * ./engine.ts prices from supplier products and rate cards. Keys are stable URL segments:
 *   pavers · tiles · plants · grass · irrigation · lighting · decorative-stones · structures · material-carriage
 */
import { z } from 'zod';

import { badRequest } from '../../lib/errors';
import { zId, zodToAppError } from '../../lib/http';
import type { EstimateBuilder, SlotConfig } from './engine';
import { areaSqFt, describeArea, formatNumber, type AreaInput, type Measure, type MeasureKind } from './units';

export const CALCULATOR_KEYS = ['pavers', 'tiles', 'plants', 'grass', 'irrigation', 'lighting', 'decorative-stones', 'structures', 'material-carriage'] as const;
export type CalculatorKey = (typeof CALCULATOR_KEYS)[number];

export function isCalculatorKey(value: string): value is CalculatorKey {
  return (CALCULATOR_KEYS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------------------------------
// Form metadata (GET /estimator/calculators)
// ---------------------------------------------------------------------------------------------------

/** One input of a calculator form. */
export interface InputFieldDTO {
  key: string;
  /**
   * area    → { mode: "AREA", value, unit: "SQ_FT"|"SQ_M" } or { mode: "DIMENSIONS", length, width, unit: "FT"|"M" }
   * number / integer / boolean / select → plain values; items → [{ productId, quantity }]
   */
  type: 'area' | 'number' | 'integer' | 'boolean' | 'select' | 'items';
  label: string;
  help?: string;
  required: boolean;
  default?: unknown;
  min?: number;
  max?: number;
  step?: number;
  /** Display unit, e.g. "inches", "ft", "truckloads". */
  unit?: string;
  options?: Array<{ value: string; label: string }>;
  /** Show the field only when another input has this value. */
  visibleWhen?: { input: string; equals: unknown };
}

/** A product picker of a calculator. */
export interface ProductSlotDTO {
  key: SlotConfig['key'];
  label: string;
  /** Where the chosen product id goes in the estimate request. */
  field: 'productId' | 'inputs.soilProductId' | 'inputs.sprinklerProductId' | 'inputs.items[].productId';
  /** False: material prices are only included when a product is chosen (listed under `missing` otherwise, unless `optional`). */
  required: boolean;
  /** True: leaving it empty is normal (e.g. the rate card already includes materials). */
  optional: boolean;
  /** What the quantity is derived from. */
  quantityBasis: MeasureKind[];
  /** Units a product may be sold in for this slot (others are not offered by the product picker). */
  supportedUnits: string[];
  visibleWhen?: { input: string; equals: unknown };
  help: string;
}

/** A rate card a calculator may use. */
export interface RateCardUseDTO {
  key: string;
  label: string;
  usedFor: string;
}

/** Normalised description of an estimate (summary line, draft project title, area). */
export interface EstimateDescription {
  summary: string;
  projectTitle: string;
  areaSqFt: number | null;
}

/** A calculator (type-erased view used by the service). */
export interface Calculator {
  key: CalculatorKey;
  label: string;
  description: string;
  /** lucide icon name. */
  icon: string;
  /** Main category (drafted projects use it). */
  categorySlug: string;
  /** Slot of the request's top-level `productId` (null: not accepted). */
  mainSlot: SlotConfig | null;
  inputs: InputFieldDTO[];
  slots: ProductSlotDTO[];
  rateCards: RateCardUseDTO[];
  notes: string[];
  /** Validates and normalises `inputs` (defaults applied). Throws 400 VALIDATION_ERROR. */
  parseInputs(raw: unknown): Record<string, unknown>;
  /** Products referenced by normalised inputs + the top-level productId, with their slots. */
  products(inputs: Record<string, unknown>, productId: string | null): Array<{ slot: SlotConfig; productId: string; field: string }>;
  compute(builder: EstimateBuilder, inputs: Record<string, unknown>, productId: string | null): EstimateDescription;
}

/** Slot lookup for the product picker (`slot` query parameter). */
export function slotOf(calculator: Calculator, slotKey: string): SlotConfig | null {
  if (slotKey === 'main') return calculator.mainSlot ?? (calculator.key === 'plants' ? PLANT_SLOT : null);
  return SLOTS_BY_CALCULATOR[calculator.key].find((slot) => slot.key === slotKey) ?? null;
}

// ---------------------------------------------------------------------------------------------------
// Shared schemas
// ---------------------------------------------------------------------------------------------------

const MAX_AREA_SQ_FT = 1_000_000;

export const zAreaInput = z
  .discriminatedUnion('mode', [
    z.object({
      mode: z.literal('AREA'),
      value: z.number().positive('Enter an area greater than zero.').max(MAX_AREA_SQ_FT),
      unit: z.enum(['SQ_FT', 'SQ_M']).default('SQ_FT'),
    }),
    z.object({
      mode: z.literal('DIMENSIONS'),
      length: z.number().positive('Enter a length greater than zero.').max(10_000),
      width: z.number().positive('Enter a width greater than zero.').max(10_000),
      unit: z.enum(['FT', 'M']).default('FT'),
    }),
  ])
  .refine((area) => areaSqFt(area) >= 1 && areaSqFt(area) <= MAX_AREA_SQ_FT, { message: 'The area must be between 1 and 1,000,000 sq ft.' });

const zTransportLoads = z.number().int('Use whole truckloads.').min(1).max(50).default(1);

const areaField = (label: string, help: string): InputFieldDTO => ({ key: 'area', type: 'area', label, help, required: true, min: 1, max: MAX_AREA_SQ_FT });
const booleanField = (key: string, label: string, help: string, defaultValue: boolean): InputFieldDTO => ({ key, type: 'boolean', label, help, required: false, default: defaultValue });
const transportFields: InputFieldDTO[] = [
  booleanField('transport', 'Add material transport', 'Carriage of materials to your site by truck (Poday Wala transport rate).', false),
  {
    key: 'transportLoads',
    type: 'integer',
    label: 'Truckloads',
    help: 'Ask Poday Wala how many truckloads your order needs.',
    required: false,
    default: 1,
    min: 1,
    max: 50,
    step: 1,
    unit: 'truckloads',
    visibleWhen: { input: 'transport', equals: true },
  },
];

function slotDTO(
  slot: SlotConfig,
  field: ProductSlotDTO['field'],
  supportedUnits: string[],
  help: string,
  extra: { optional?: boolean; visibleWhen?: ProductSlotDTO['visibleWhen'] } = {},
): ProductSlotDTO {
  return {
    key: slot.key,
    label: slot.label,
    field,
    required: false,
    optional: extra.optional ?? false,
    quantityBasis: [...slot.bases],
    supportedUnits,
    ...(extra.visibleWhen ? { visibleWhen: extra.visibleWhen } : {}),
    help,
  };
}

function areaMeasure(area: AreaInput): Measure {
  return { kind: 'AREA', value: areaSqFt(area) };
}

const deliveredHint = (builder: EstimateBuilder, productId: string | null): string[] =>
  builder.supplierDelivers(productId) ? ['Poday Wala delivers this product to your city - separate transport may not be needed'] : [];

// ---------------------------------------------------------------------------------------------------
// Product slots
// ---------------------------------------------------------------------------------------------------

const PAVER_SLOT: SlotConfig = {
  key: 'main',
  label: 'Paver',
  bases: ['AREA'],
  categories: [{ category: 'pavers-hard-landscaping', subcategories: ['interlocking-pavers', 'concrete-pavers', 'decorative-pavers', 'natural-stone-paving'] }],
};
const TILE_SLOT: SlotConfig = {
  key: 'main',
  label: 'Tile',
  bases: ['AREA'],
  categories: [
    {
      category: 'outdoor-tiling-flooring',
      subcategories: ['outdoor-floor-tiles', 'anti-slip-tiles', 'porcelain-tiles', 'ceramic-tiles', 'natural-stone-flooring', 'patio-tiles', 'rooftop-flooring', 'poolside-tiles'],
    },
  ],
};
const PLANT_SLOT: SlotConfig = {
  key: 'plant',
  label: 'Plant',
  bases: ['COUNT'],
  categories: [
    {
      category: 'plants-soft-landscaping',
      // Plant sections; products in their level-3 sub-sections match through the section (estimator/service.ts).
      subcategories: [
        'indoor-plants',
        'outdoor-plants',
        'decorative-plants',
        'flowering-plants',
        'trees',
        'shrubs',
        'hedges',
        'hanging-plants',
        'fruit-plants',
        'palms',
        'climbers-creepers',
        'succulents-cacti',
        'herb-plants',
        'vegetable-plants',
        'bonsai',
      ],
    },
  ],
};
const GRASS_SLOT: SlotConfig = {
  key: 'main',
  label: 'Grass',
  bases: ['AREA'],
  categories: [{ category: 'plants-soft-landscaping', subcategories: ['lawn-grass', 'artificial-grass'] }],
};
const SOIL_SLOT: SlotConfig = {
  key: 'soil',
  label: 'Soil',
  bases: ['VOLUME'],
  categories: [
    { category: 'plants-soft-landscaping', subcategories: ['soil', 'compost'] },
    { category: 'material-transport-delivery', subcategories: ['soil-delivery'] },
  ],
};
const PIPE_SLOT: SlotConfig = {
  key: 'main',
  label: 'Pipe or drip line',
  bases: ['LENGTH'],
  categories: [{ category: 'irrigation-water-features', subcategories: ['drip-irrigation', 'irrigation-pipes', 'garden-watering-systems'] }],
};
const SPRINKLER_SLOT: SlotConfig = {
  key: 'sprinkler',
  label: 'Sprinkler head',
  bases: ['COUNT'],
  categories: [{ category: 'irrigation-water-features', subcategories: ['sprinkler-systems'] }],
};
const LIGHT_SLOT: SlotConfig = {
  key: 'main',
  label: 'Light',
  bases: ['COUNT'],
  categories: [{ category: 'outdoor-structures-decor', subcategories: ['outdoor-lighting', 'solar-lights'] }],
};
/** Typical bulk density of decorative gravel / pebbles: ~1,600 kg per cubic metre ≈ 45 kg per cubic foot. */
export const DECORATIVE_STONE_KG_PER_CU_FT = 45;
const STONE_SLOT: SlotConfig = {
  key: 'main',
  label: 'Decorative stone',
  bases: ['VOLUME', 'AREA'],
  categories: [
    { category: 'outdoor-structures-decor', subcategories: ['decorative-stones'] },
    { category: 'material-transport-delivery', subcategories: ['gravel-delivery'] },
  ],
  densityKgPerCuFt: DECORATIVE_STONE_KG_PER_CU_FT,
};
const STRUCTURE_SLOT: SlotConfig = {
  key: 'main',
  label: 'Structure kit',
  bases: ['COUNT'],
  categories: [{ category: 'outdoor-structures-decor', subcategories: ['pergolas', 'gazebos'] }],
};
const CARRIAGE_SLOT: SlotConfig = {
  key: 'main',
  label: 'Material',
  bases: ['LOAD'],
  categories: [{ category: 'material-transport-delivery', subcategories: ['soil-delivery', 'sand-delivery', 'gravel-delivery'] }],
};

const SLOTS_BY_CALCULATOR: Record<CalculatorKey, SlotConfig[]> = {
  pavers: [PAVER_SLOT],
  tiles: [TILE_SLOT],
  plants: [PLANT_SLOT],
  grass: [GRASS_SLOT, SOIL_SLOT],
  irrigation: [PIPE_SLOT, SPRINKLER_SLOT],
  lighting: [LIGHT_SLOT],
  'decorative-stones': [STONE_SLOT],
  structures: [STRUCTURE_SLOT],
  'material-carriage': [CARRIAGE_SLOT],
};

/** Every slot of a calculator. */
export function slotsOf(key: CalculatorKey): readonly SlotConfig[] {
  return SLOTS_BY_CALCULATOR[key];
}

// ---------------------------------------------------------------------------------------------------
// Calculator factory
// ---------------------------------------------------------------------------------------------------

interface CalculatorSpec<S extends z.ZodType> extends Omit<Calculator, 'parseInputs' | 'products' | 'compute'> {
  schema: S;
  products(inputs: z.output<S>, productId: string | null): Array<{ slot: SlotConfig; productId: string; field: string }>;
  compute(builder: EstimateBuilder, inputs: z.output<S>, productId: string | null): EstimateDescription;
}

function defineCalculator<S extends z.ZodType>(spec: CalculatorSpec<S>): Calculator {
  const { schema, products, compute, ...meta } = spec;
  return {
    ...meta,
    parseInputs(raw) {
      const parsed = schema.safeParse(raw ?? {});
      if (!parsed.success) {
        const error = zodToAppError(parsed.error, 'body');
        // Report field paths relative to the request body.
        const details = error.details as { fields: Record<string, string>; issues: Array<{ path: string; message: string; code: string }> };
        const fields = Object.fromEntries(Object.entries(details.fields).map(([path, message]) => [`inputs.${path}`.replace(/\.$/, ''), message]));
        throw badRequest(error.message, { ...details, fields, issues: details.issues.map((issue) => ({ ...issue, path: `inputs.${issue.path}`.replace(/\.$/, '') })) });
      }
      return parsed.data as Record<string, unknown>;
    },
    products: (inputs, productId) => products(inputs as z.output<S>, productId),
    compute: (builder, inputs, productId) => compute(builder, inputs as z.output<S>, productId),
  };
}

const mainOnly = (slot: SlotConfig) => (_inputs: unknown, productId: string | null) => (productId ? [{ slot, productId, field: 'productId' }] : []);

// ---------------------------------------------------------------------------------------------------
// Calculators
// ---------------------------------------------------------------------------------------------------

const AREA_UNITS = ['PER_SQ_FT', 'PER_SQ_M', 'PER_PIECE'];

const pavers = defineCalculator({
  key: 'pavers',
  label: 'Pavers',
  description: 'Interlocking, concrete and natural stone paving for driveways, paths and patios.',
  icon: 'brick-wall',
  categorySlug: 'pavers-hard-landscaping',
  mainSlot: PAVER_SLOT,
  inputs: [
    areaField('Area to pave', 'Total area, or length × width, in feet or metres.'),
    booleanField('installation', 'Add paver laying', 'Base preparation, sand bedding, laying and compaction by the Poday Wala team.', true),
    booleanField('groundPreparation', 'Add ground leveling', 'Leveling and grading the ground before paving.', false),
    ...transportFields,
  ],
  slots: [slotDTO(PAVER_SLOT, 'productId', AREA_UNITS, 'Pavers sold per sq ft, per sq m, or per piece when the listing gives the piece size.')],
  rateCards: [
    { key: 'paver_installation', label: 'Paver installation', usedFor: 'Paver laying (per sq ft)' },
    { key: 'ground_leveling', label: 'Ground leveling', usedFor: 'Ground leveling (per sq ft)' },
    { key: 'material_transport', label: 'Material transport', usedFor: 'Truckloads of material' },
  ],
  notes: ['Paver quantities include the wastage allowance and are rounded up to the product\'s order step.'],
  schema: z.object({
    area: zAreaInput,
    installation: z.boolean().default(true),
    groundPreparation: z.boolean().default(false),
    transport: z.boolean().default(false),
    transportLoads: zTransportLoads,
  }),
  products: mainOnly(PAVER_SLOT),
  compute(builder, inputs, productId) {
    const area = areaMeasure(inputs.area);
    builder.material(PAVER_SLOT, productId, [area]);
    if (inputs.installation) builder.rateCard('paver_installation', 'Paver laying', [area], 'LABOUR');
    if (inputs.groundPreparation) builder.rateCard('ground_leveling', 'Ground leveling', [area], 'LABOUR');
    if (inputs.transport) builder.rateCard('material_transport', 'Material transport', [{ kind: 'LOAD', value: inputs.transportLoads }], 'TRANSPORT', { notes: deliveredHint(builder, productId) });
    return { summary: `${describeArea(inputs.area)} of paving`, projectTitle: `Paving - ${formatNumber(area.value)} sq ft`, areaSqFt: area.value };
  },
});

const tiles = defineCalculator({
  key: 'tiles',
  label: 'Outdoor tiles',
  description: 'Anti-slip, porcelain, ceramic and stone tiles for patios, rooftops and poolsides.',
  icon: 'layout-grid',
  categorySlug: 'outdoor-tiling-flooring',
  mainSlot: TILE_SLOT,
  inputs: [
    areaField('Area to tile', 'Total area, or length × width, in feet or metres.'),
    booleanField('installation', 'Add tile fixing', 'Fixing tiles with adhesive or a mortar bed, by the Poday Wala team.', true),
    ...transportFields,
  ],
  slots: [slotDTO(TILE_SLOT, 'productId', AREA_UNITS, 'Tiles sold per sq ft, per sq m, or per piece when the listing gives the tile size (e.g. "60 x 60 cm").')],
  rateCards: [
    { key: 'tile_installation', label: 'Tile installation', usedFor: 'Tile fixing (per sq ft)' },
    { key: 'material_transport', label: 'Material transport', usedFor: 'Truckloads of material' },
  ],
  notes: ['Tile quantities include the wastage allowance for cutting and breakage.'],
  schema: z.object({
    area: zAreaInput,
    installation: z.boolean().default(true),
    transport: z.boolean().default(false),
    transportLoads: zTransportLoads,
  }),
  products: mainOnly(TILE_SLOT),
  compute(builder, inputs, productId) {
    const area = areaMeasure(inputs.area);
    builder.material(TILE_SLOT, productId, [area]);
    if (inputs.installation) builder.rateCard('tile_installation', 'Tile fixing', [area], 'LABOUR');
    if (inputs.transport) builder.rateCard('material_transport', 'Material transport', [{ kind: 'LOAD', value: inputs.transportLoads }], 'TRANSPORT', { notes: deliveredHint(builder, productId) });
    return { summary: `${describeArea(inputs.area)} of outdoor tiling`, projectTitle: `Outdoor tiling - ${formatNumber(area.value)} sq ft`, areaSqFt: area.value };
  },
});

const plants = defineCalculator({
  key: 'plants',
  label: 'Plants',
  description: 'Plants, shrubs, hedges and trees from nurseries, with optional planting.',
  icon: 'sprout',
  categorySlug: 'plants-soft-landscaping',
  mainSlot: null,
  inputs: [
    {
      key: 'items',
      type: 'items',
      label: 'Plants',
      help: 'Choose up to 30 plants and how many of each: [{ productId, quantity }].',
      required: true,
      min: 1,
      max: 30,
    },
    booleanField('installation', 'Add planting', 'Bed preparation, planting and first watering, per plant.', true),
  ],
  slots: [slotDTO(PLANT_SLOT, 'inputs.items[].productId', ['PER_PLANT', 'PER_PIECE'], 'Plants sold per plant or per piece (pot).')],
  rateCards: [{ key: 'plant_installation', label: 'Plant installation', usedFor: 'Planting (per plant)' }],
  notes: ['Counted items such as plants get no wastage allowance.'],
  schema: z.object({
    items: z
      .array(z.object({ productId: zId, quantity: z.number().int('Use whole numbers of plants.').min(1).max(10_000) }))
      .min(1, 'Choose at least one plant.')
      .max(30)
      .refine((items) => new Set(items.map((item) => item.productId)).size === items.length, { message: 'Each plant can be listed once - change its quantity instead.' }),
    installation: z.boolean().default(true),
  }),
  products: (inputs) => inputs.items.map((item, index) => ({ slot: PLANT_SLOT, productId: item.productId, field: `inputs.items.${index}.productId` })),
  compute(builder, inputs) {
    let total = 0;
    for (const item of inputs.items) {
      builder.material(PLANT_SLOT, item.productId, [{ kind: 'COUNT', value: item.quantity }], { key: `material:plant:${item.productId}` });
      total += item.quantity;
    }
    if (inputs.installation) builder.rateCard('plant_installation', 'Planting', [{ kind: 'COUNT', value: total }], 'LABOUR');
    const noun = total === 1 ? 'plant' : 'plants';
    return { summary: `${formatNumber(total)} ${noun}`, projectTitle: `Planting - ${formatNumber(total)} ${noun}`, areaSqFt: null };
  },
});

const grass = defineCalculator({
  key: 'grass',
  label: 'Lawn & grass',
  description: 'Natural grass sod or artificial turf, with leveling and soil filling.',
  icon: 'trees',
  categorySlug: 'plants-soft-landscaping',
  mainSlot: GRASS_SLOT,
  inputs: [
    areaField('Lawn area', 'Total area, or length × width, in feet or metres.'),
    booleanField('installation', 'Add grass laying', 'Laying sod or fixing artificial turf on the prepared ground.', true),
    booleanField('groundPreparation', 'Add ground leveling', 'Leveling and grading before the lawn is laid.', false),
    booleanField('soilFilling', 'Add soil filling', 'Spreading new soil to raise or improve the ground.', false),
    {
      key: 'soilDepthInches',
      type: 'number',
      label: 'Soil depth',
      help: 'How deep the new soil layer should be.',
      required: false,
      default: 3,
      min: 0.5,
      max: 24,
      step: 0.5,
      unit: 'inches',
      visibleWhen: { input: 'soilFilling', equals: true },
    },
    ...transportFields,
  ],
  slots: [
    slotDTO(GRASS_SLOT, 'productId', AREA_UNITS, 'Grass sod or artificial turf sold per sq ft or per sq m.'),
    slotDTO(SOIL_SLOT, 'inputs.soilProductId', ['PER_CUBIC_FT', 'PER_TRUCKLOAD', 'PER_BAG'], 'Soil sold per cubic ft, or per bag / truckload when the listing states its volume.', {
      visibleWhen: { input: 'soilFilling', equals: true },
    }),
  ],
  rateCards: [
    { key: 'grass_installation', label: 'Lawn grass installation', usedFor: 'Grass laying (per sq ft)' },
    { key: 'ground_leveling', label: 'Ground leveling', usedFor: 'Ground leveling (per sq ft)' },
    { key: 'soil_filling', label: 'Soil filling', usedFor: 'Soil filling labour (per cu ft)' },
    { key: 'material_transport', label: 'Material transport', usedFor: 'Truckloads of material' },
  ],
  notes: ['Soil volume = lawn area × soil depth.'],
  schema: z.object({
    area: zAreaInput,
    installation: z.boolean().default(true),
    groundPreparation: z.boolean().default(false),
    soilFilling: z.boolean().default(false),
    soilDepthInches: z.number().min(0.5).max(24).default(3),
    soilProductId: zId.optional(),
    transport: z.boolean().default(false),
    transportLoads: zTransportLoads,
  }),
  products: (inputs, productId) => [
    ...(productId ? [{ slot: GRASS_SLOT, productId, field: 'productId' }] : []),
    ...(inputs.soilFilling && inputs.soilProductId ? [{ slot: SOIL_SLOT, productId: inputs.soilProductId, field: 'inputs.soilProductId' }] : []),
  ],
  compute(builder, inputs, productId) {
    const area = areaMeasure(inputs.area);
    builder.material(GRASS_SLOT, productId, [area]);
    if (inputs.installation) builder.rateCard('grass_installation', 'Grass laying', [area], 'LABOUR');
    if (inputs.groundPreparation) builder.rateCard('ground_leveling', 'Ground leveling', [area], 'LABOUR');
    if (inputs.soilFilling) {
      const volume: Measure = { kind: 'VOLUME', value: (area.value * inputs.soilDepthInches) / 12 };
      builder.material(SOIL_SLOT, inputs.soilProductId ?? null, [volume], { label: 'Soil' });
      builder.rateCard('soil_filling', 'Soil filling', [volume], 'LABOUR', { notes: [`${formatNumber(volume.value)} cu ft at ${formatNumber(inputs.soilDepthInches)} inches deep`] });
    }
    if (inputs.transport) builder.rateCard('material_transport', 'Material transport', [{ kind: 'LOAD', value: inputs.transportLoads }], 'TRANSPORT', { notes: deliveredHint(builder, productId) });
    return { summary: `${describeArea(inputs.area)} of lawn`, projectTitle: `Lawn - ${formatNumber(area.value)} sq ft`, areaSqFt: area.value };
  },
});

const irrigation = defineCalculator({
  key: 'irrigation',
  label: 'Irrigation',
  description: 'Drip lines or sprinkler systems for lawns, beds and pots.',
  icon: 'droplets',
  categorySlug: 'irrigation-water-features',
  mainSlot: PIPE_SLOT,
  inputs: [
    {
      key: 'system',
      type: 'select',
      label: 'System',
      required: true,
      default: 'DRIP',
      options: [
        { value: 'DRIP', label: 'Drip irrigation' },
        { value: 'SPRINKLER', label: 'Sprinklers' },
      ],
    },
    {
      key: 'pipeLengthFt',
      type: 'number',
      label: 'Pipe / drip line length',
      help: 'Total running length of pipe. Required for drip systems.',
      required: false,
      min: 1,
      max: 100_000,
      unit: 'ft',
    },
    {
      key: 'sprinklerPoints',
      type: 'integer',
      label: 'Sprinkler points',
      help: 'Number of sprinkler heads.',
      required: false,
      min: 1,
      max: 1000,
      step: 1,
      visibleWhen: { input: 'system', equals: 'SPRINKLER' },
    },
    booleanField('installation', 'Add installation', 'Laying lines, fitting emitters / sprinklers and testing.', true),
  ],
  slots: [
    slotDTO(PIPE_SLOT, 'productId', ['PER_RUNNING_FT', 'PER_PIECE'], 'Pipe or drip line sold per running ft, or per piece / roll when the listing states its length.'),
    slotDTO(SPRINKLER_SLOT, 'inputs.sprinklerProductId', ['PER_PIECE'], 'Sprinkler heads sold per piece.', { visibleWhen: { input: 'system', equals: 'SPRINKLER' } }),
  ],
  rateCards: [
    { key: 'drip_irrigation_installation', label: 'Drip irrigation installation', usedFor: 'Drip installation (per running ft)' },
    { key: 'sprinkler_installation', label: 'Sprinkler installation', usedFor: 'Sprinkler installation (per point)' },
  ],
  notes: ['Pipe lengths include the wastage allowance; sprinkler heads are counted exactly.'],
  schema: z
    .object({
      system: z.enum(['DRIP', 'SPRINKLER']).default('DRIP'),
      pipeLengthFt: z.number().positive().max(100_000).optional(),
      sprinklerPoints: z.number().int().min(1).max(1000).optional(),
      sprinklerProductId: zId.optional(),
      installation: z.boolean().default(true),
    })
    .superRefine((value, ctx) => {
      if (value.system === 'DRIP' && value.pipeLengthFt === undefined) ctx.addIssue({ code: 'custom', path: ['pipeLengthFt'], message: 'Enter the length of drip line.' });
      if (value.system === 'SPRINKLER' && value.sprinklerPoints === undefined) {
        ctx.addIssue({ code: 'custom', path: ['sprinklerPoints'], message: 'Enter how many sprinkler points you need.' });
      }
    }),
  products: (inputs, productId) => [
    ...(productId ? [{ slot: PIPE_SLOT, productId, field: 'productId' }] : []),
    ...(inputs.system === 'SPRINKLER' && inputs.sprinklerProductId ? [{ slot: SPRINKLER_SLOT, productId: inputs.sprinklerProductId, field: 'inputs.sprinklerProductId' }] : []),
  ],
  compute(builder, inputs, productId) {
    const length: Measure | null = inputs.pipeLengthFt !== undefined ? { kind: 'LENGTH', value: inputs.pipeLengthFt } : null;
    if (inputs.system === 'DRIP') {
      if (length) builder.material(PIPE_SLOT, productId, [length]);
      if (inputs.installation && length) builder.rateCard('drip_irrigation_installation', 'Drip system installation', [length], 'LABOUR');
      const feet = formatNumber(inputs.pipeLengthFt ?? 0);
      return { summary: `${feet} ft of drip irrigation`, projectTitle: `Drip irrigation - ${feet} ft`, areaSqFt: null };
    }
    const points = inputs.sprinklerPoints ?? 0;
    if (length) builder.material(PIPE_SLOT, productId, [length], { optional: true });
    else if (productId) builder.missing('PRODUCT_QUANTITY_UNKNOWN', PIPE_SLOT.label, 'Enter the pipe length to include pipe prices.');
    builder.material(SPRINKLER_SLOT, inputs.sprinklerProductId ?? null, [{ kind: 'COUNT', value: points }], { label: 'Sprinkler heads' });
    if (inputs.installation) builder.rateCard('sprinkler_installation', 'Sprinkler installation', [{ kind: 'COUNT', value: points }], 'LABOUR');
    const noun = points === 1 ? 'point' : 'points';
    return { summary: `${points} sprinkler ${noun}`, projectTitle: `Sprinkler system - ${points} ${noun}`, areaSqFt: null };
  },
});

const lighting = defineCalculator({
  key: 'lighting',
  label: 'Garden lighting',
  description: 'Path, garden and solar lights with fitting.',
  icon: 'lamp',
  categorySlug: 'outdoor-structures-decor',
  mainSlot: LIGHT_SLOT,
  inputs: [
    { key: 'lightCount', type: 'integer', label: 'Number of lights', required: true, min: 1, max: 500, step: 1 },
    booleanField('installation', 'Add light fitting', 'Fixing and wiring each light (solar lights usually need no wiring).', true),
  ],
  slots: [slotDTO(LIGHT_SLOT, 'productId', ['PER_PIECE'], 'Lights sold per piece.')],
  rateCards: [{ key: 'light_installation', label: 'Light installation', usedFor: 'Fitting (per light)' }],
  notes: ['Cables, switches and electrical work beyond fitting are included in Poday Wala\'s quotation.'],
  schema: z.object({
    lightCount: z.number().int('Use whole numbers of lights.').min(1).max(500),
    installation: z.boolean().default(true),
  }),
  products: mainOnly(LIGHT_SLOT),
  compute(builder, inputs, productId) {
    const count: Measure = { kind: 'COUNT', value: inputs.lightCount };
    builder.material(LIGHT_SLOT, productId, [count]);
    if (inputs.installation) builder.rateCard('light_installation', 'Light fitting', [count], 'LABOUR');
    const noun = inputs.lightCount === 1 ? 'light' : 'lights';
    return { summary: `${inputs.lightCount} ${noun}`, projectTitle: `Garden lighting - ${inputs.lightCount} ${noun}`, areaSqFt: null };
  },
});

const decorativeStones = defineCalculator({
  key: 'decorative-stones',
  label: 'Decorative stones',
  description: 'Pebbles and gravel beds, borders and dry rivers.',
  icon: 'gem',
  categorySlug: 'outdoor-structures-decor',
  mainSlot: STONE_SLOT,
  inputs: [
    areaField('Area to cover', 'Total area, or length × width, in feet or metres.'),
    { key: 'depthInches', type: 'number', label: 'Layer depth', help: 'Typical beds are 2 inches deep.', required: false, default: 2, min: 0.5, max: 12, step: 0.5, unit: 'inches' },
    booleanField('installation', 'Add stone laying', 'Preparing the bed (weed sheet, edging) and spreading the stones.', true),
    ...transportFields,
  ],
  slots: [
    slotDTO(
      STONE_SLOT,
      'productId',
      ['PER_CUBIC_FT', 'PER_BAG', 'PER_KG', 'PER_TRUCKLOAD', 'PER_SQ_FT', 'PER_SQ_M'],
      'Stones sold per cubic ft, per bag / kg (converted by weight), per truckload with a stated load volume, or per sq ft.',
    ),
  ],
  rateCards: [
    { key: 'decorative_stone_installation', label: 'Decorative stone installation', usedFor: 'Stone laying (per sq ft)' },
    { key: 'material_transport', label: 'Material transport', usedFor: 'Truckloads of material' },
  ],
  notes: ['Stone volume = area × layer depth. Stones sold by weight use a typical bulk density of about 45 kg per cubic foot.'],
  schema: z.object({
    area: zAreaInput,
    depthInches: z.number().min(0.5).max(12).default(2),
    installation: z.boolean().default(true),
    transport: z.boolean().default(false),
    transportLoads: zTransportLoads,
  }),
  products: mainOnly(STONE_SLOT),
  compute(builder, inputs, productId) {
    const area = areaMeasure(inputs.area);
    const volume: Measure = { kind: 'VOLUME', value: (area.value * inputs.depthInches) / 12 };
    builder.material(STONE_SLOT, productId, [volume, area]);
    if (inputs.installation) builder.rateCard('decorative_stone_installation', 'Stone laying', [area], 'LABOUR');
    if (inputs.transport) builder.rateCard('material_transport', 'Material transport', [{ kind: 'LOAD', value: inputs.transportLoads }], 'TRANSPORT', { notes: deliveredHint(builder, productId) });
    return {
      summary: `${describeArea(inputs.area)} at ${formatNumber(inputs.depthInches)} inches deep`,
      projectTitle: `Decorative stones - ${formatNumber(area.value)} sq ft`,
      areaSqFt: area.value,
    };
  },
});

const structures = defineCalculator({
  key: 'structures',
  label: 'Pergolas & gazebos',
  description: 'Pergola or gazebo construction, optionally with a ready-made kit.',
  icon: 'tent',
  categorySlug: 'outdoor-structures-decor',
  mainSlot: STRUCTURE_SLOT,
  inputs: [
    {
      key: 'structureType',
      type: 'select',
      label: 'Structure',
      required: true,
      default: 'PERGOLA',
      options: [
        { value: 'PERGOLA', label: 'Pergola' },
        { value: 'GAZEBO', label: 'Gazebo' },
      ],
    },
    areaField('Footprint of one structure', 'Covered area, or length × width, in feet or metres.'),
    { key: 'units', type: 'integer', label: 'How many', required: false, default: 1, min: 1, max: 10, step: 1 },
    booleanField('installation', 'Add construction', 'Building the structure on site (the rate card says what materials are included).', true),
  ],
  slots: [slotDTO(STRUCTURE_SLOT, 'productId', ['PER_PIECE'], 'Optional ready-made kit sold per piece.', { optional: true })],
  rateCards: [
    { key: 'pergola_installation', label: 'Pergola construction', usedFor: 'Pergola construction (per sq ft)' },
    { key: 'gazebo_installation', label: 'Gazebo construction', usedFor: 'Gazebo construction (per sq ft, per gazebo or per project)' },
  ],
  notes: ['Construction rates may already include standard materials - see the rate notes on the line.'],
  schema: z.object({
    structureType: z.enum(['PERGOLA', 'GAZEBO']).default('PERGOLA'),
    area: zAreaInput,
    units: z.number().int().min(1).max(10).default(1),
    installation: z.boolean().default(true),
  }),
  products: mainOnly(STRUCTURE_SLOT),
  compute(builder, inputs, productId) {
    const single = areaMeasure(inputs.area);
    const total: Measure = { kind: 'AREA', value: single.value * inputs.units };
    const count = inputs.units;
    builder.material(STRUCTURE_SLOT, productId, [{ kind: 'COUNT', value: count }], { optional: true });
    const isPergola = inputs.structureType === 'PERGOLA';
    if (inputs.installation) {
      builder.rateCard(
        isPergola ? 'pergola_installation' : 'gazebo_installation',
        isPergola ? 'Pergola construction' : 'Gazebo construction',
        [total, { kind: 'PROJECT', value: count }, { kind: 'COUNT', value: count }],
        'LABOUR',
      );
    }
    const name = isPergola ? 'pergola' : 'gazebo';
    const label = count === 1 ? name : `${name}s`;
    return {
      summary: `${count} ${label}, ${describeArea(inputs.area)} each`,
      projectTitle: `${isPergola ? 'Pergola' : 'Gazebo'} - ${formatNumber(total.value)} sq ft`,
      areaSqFt: total.value,
    };
  },
});

const materialCarriage = defineCalculator({
  key: 'material-carriage',
  label: 'Material carriage',
  description: 'Soil, sand and gravel by the truckload, transport and loading labour.',
  icon: 'truck',
  categorySlug: 'material-transport-delivery',
  mainSlot: CARRIAGE_SLOT,
  inputs: [
    { key: 'loads', type: 'integer', label: 'Truckloads', required: true, min: 1, max: 100, step: 1, unit: 'truckloads' },
    booleanField('transport', 'Add transport', 'Carriage within the city (Poday Wala transport rate per truckload).', true),
    {
      key: 'labourDays',
      type: 'integer',
      label: 'Loading & unloading labour',
      help: 'Days of skilled labour for loading, unloading and shifting.',
      required: false,
      default: 0,
      min: 0,
      max: 60,
      step: 1,
      unit: 'days',
    },
  ],
  slots: [slotDTO(CARRIAGE_SLOT, 'productId', ['PER_TRUCKLOAD'], 'Optional material sold per truckload (sand, gravel, soil).', { optional: true })],
  rateCards: [
    { key: 'material_transport', label: 'Material transport', usedFor: 'Transport (per truckload)' },
    { key: 'labour_day', label: 'Skilled labour', usedFor: 'Loading and unloading (per day)' },
  ],
  notes: ['If the chosen material already includes delivery you may not need separate transport.'],
  schema: z.object({
    loads: z.number().int('Use whole truckloads.').min(1).max(100),
    transport: z.boolean().default(true),
    labourDays: z.number().int().min(0).max(60).default(0),
  }),
  products: mainOnly(CARRIAGE_SLOT),
  compute(builder, inputs, productId) {
    const loads: Measure = { kind: 'LOAD', value: inputs.loads };
    builder.material(CARRIAGE_SLOT, productId, [loads], { optional: true });
    if (inputs.transport) {
      const product = productId ? builder.ctx.products.get(productId) : undefined;
      const notes = product?.deliveryChargeType === 'FREE' ? ['The selected material already includes delivery - you may not need separate transport'] : [];
      builder.rateCard('material_transport', 'Material transport', [loads], 'TRANSPORT', { notes });
    }
    if (inputs.labourDays > 0) builder.rateCard('labour_day', 'Loading and unloading labour', [{ kind: 'DAYS', value: inputs.labourDays }], 'LABOUR');
    const noun = inputs.loads === 1 ? 'truckload' : 'truckloads';
    return { summary: `${inputs.loads} ${noun}`, projectTitle: `Material carriage - ${inputs.loads} ${noun}`, areaSqFt: null };
  },
});

/** Every calculator by key (display order = CALCULATOR_KEYS). */
export const CALCULATORS: Record<CalculatorKey, Calculator> = {
  pavers,
  tiles,
  plants,
  grass,
  irrigation,
  lighting,
  'decorative-stones': decorativeStones,
  structures,
  'material-carriage': materialCarriage,
};

/** Rate card keys used by any calculator. */
export const ESTIMATOR_RATE_CARD_KEYS = [...new Set(Object.values(CALCULATORS).flatMap((calculator) => calculator.rateCards.map((card) => card.key)))];
