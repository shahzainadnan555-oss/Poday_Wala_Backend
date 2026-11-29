/**
 * Structured Outputs schemas of the AI module - OWNER: AI (docs/integrations/openai.md §2.6, §12.4).
 *
 * - `GardenAnalysisSchema`: strict JSON schema of the vision analysis (every field required, `null` for
 *   unknown values). The same zod schema validates the model output on our side.
 * - `buildRecommendationFormat(...)`: strict schema of the recommendation step. Catalog choices are JSON
 *   schema enums of short candidate refs (P01…, M01…, S01…) built per request from REAL catalog rows; the
 *   server maps refs back to product/service ids and drops anything unknown (business rule 5).
 * - `parseRecommendationOutput(...)`: lenient server-side validation: a malformed structure is an error
 *   (→ generation FAILED + credit refund); unknown refs inside a valid structure are dropped and counted.
 */
import { zodTextFormat } from 'openai/helpers/zod';
import { z } from 'zod';

import { CATEGORY_SLUGS, isCategorySlug, isZone, ZONES, type CategorySlug, type Zone } from './options';
import { clip } from './util';

// ---------------------------------------------------------------------------------------------------
// Vision analysis
// ---------------------------------------------------------------------------------------------------

export const UNUSABLE_REASONS = ['NOT_OUTDOOR', 'TOO_DARK', 'TOO_BLURRY', 'NO_GROUND_VISIBLE', 'PEOPLE_PROMINENT', 'INAPPROPRIATE', 'OTHER'] as const;
export type UnusableReason = (typeof UNUSABLE_REASONS)[number];

export const STRUCTURE_TYPES = [
  'HOUSE_FACADE',
  'WALL',
  'BOUNDARY_WALL',
  'GATE',
  'DOOR',
  'WINDOW',
  'STAIRS',
  'PILLAR',
  'BALCONY',
  'WATER_TANK',
  'ELECTRIC_POLE_OR_METER',
  'DRAIN',
  'MATURE_TREE',
  'CAR_PORCH',
  'OTHER',
] as const;

const text = z.string();

/** The vision analysis (strict structured output). */
export const GardenAnalysisSchema = z.object({
  usable: z.boolean(),
  unusableReason: z.enum(UNUSABLE_REASONS).nullable(),
  peopleVisible: z.enum(['NONE', 'INCIDENTAL', 'PROMINENT']),
  summary: text,
  visibleArea: z.object({
    description: text,
    sceneType: z.enum(['FRONT_YARD', 'BACK_YARD', 'SIDE_YARD', 'COURTYARD', 'ROOFTOP', 'TERRACE', 'LAWN', 'DRIVEWAY', 'FARMHOUSE_GROUNDS', 'EMPTY_PLOT', 'OTHER']),
    cameraView: z.enum(['GROUND_LEVEL', 'ELEVATED', 'FROM_ROOF', 'UNKNOWN']),
    estimatedAreaSqft: z.object({
      min: z.number().int().nullable(),
      max: z.number().int().nullable(),
      confidence: z.enum(['LOW', 'MEDIUM', 'HIGH']),
    }),
  }),
  existingLayout: z.object({
    groundSurface: z.enum(['BARE_SOIL', 'GRASS', 'PAVED', 'TILED', 'GRAVEL', 'CONCRETE', 'MIXED', 'UNKNOWN']),
    description: text,
  }),
  visiblePlants: z.array(
    z.object({
      name: text,
      type: z.enum(['TREE', 'SHRUB', 'HEDGE', 'FLOWERING', 'GRASS', 'CLIMBER', 'POTTED', 'OTHER']),
      condition: z.enum(['GOOD', 'FAIR', 'POOR', 'UNKNOWN']),
      keepRecommended: z.boolean(),
    }),
  ),
  structuresToPreserve: z.array(z.object({ type: z.enum(STRUCTURE_TYPES), location: text, note: text })),
  currentPaving: z.object({
    present: z.boolean(),
    material: text.nullable(),
    condition: z.enum(['GOOD', 'FAIR', 'POOR']).nullable(),
    description: text,
  }),
  landscapingZones: z.array(
    z.object({
      zone: z.enum(ZONES),
      location: text,
      approxSharePercent: z.number().int().min(0).max(100).nullable(),
      note: text,
    }),
  ),
  designOpportunities: z.array(text),
  constraints: z.array(text),
  lightAndOrientation: z
    .object({
      sunExposure: z.enum(['FULL_SUN', 'PARTIAL_SHADE', 'FULL_SHADE', 'UNKNOWN']),
      note: text,
    })
    .nullable(),
  measurementCaveats: z.array(text),
  /** Short "keep X" sentences used in the image prompt. */
  editConstraints: z.array(text),
});

export type GardenAnalysis = z.infer<typeof GardenAnalysisSchema>;

/** `text.format` for the analysis call. */
export function analysisTextFormat() {
  return zodTextFormat(GardenAnalysisSchema, 'garden_analysis');
}

const LIMITS = { short: 200, medium: 400, long: 1200, items: 20 } as const;

/** Bounds strings and array sizes of a validated analysis (stored and shown to the customer). */
export function normalizeAnalysis(analysis: GardenAnalysis): GardenAnalysis {
  const s = (value: string, max: number = LIMITS.medium) => clip(value, max);
  const list = <T>(items: T[]) => items.slice(0, LIMITS.items);
  return {
    ...analysis,
    summary: s(analysis.summary, LIMITS.long),
    visibleArea: { ...analysis.visibleArea, description: s(analysis.visibleArea.description) },
    existingLayout: { ...analysis.existingLayout, description: s(analysis.existingLayout.description) },
    visiblePlants: list(analysis.visiblePlants).map((p) => ({ ...p, name: s(p.name, LIMITS.short) })),
    structuresToPreserve: list(analysis.structuresToPreserve).map((p) => ({ ...p, location: s(p.location, LIMITS.short), note: s(p.note, LIMITS.short) })),
    currentPaving: { ...analysis.currentPaving, material: analysis.currentPaving.material ? s(analysis.currentPaving.material, LIMITS.short) : null, description: s(analysis.currentPaving.description) },
    landscapingZones: list(analysis.landscapingZones).map((z) => ({ ...z, location: s(z.location, LIMITS.short), note: s(z.note, LIMITS.short) })),
    designOpportunities: list(analysis.designOpportunities).map((v) => s(v)),
    constraints: list(analysis.constraints).map((v) => s(v)),
    lightAndOrientation: analysis.lightAndOrientation ? { ...analysis.lightAndOrientation, note: s(analysis.lightAndOrientation.note) } : null,
    measurementCaveats: list(analysis.measurementCaveats).map((v) => s(v)),
    editConstraints: list(analysis.editConstraints).map((v) => s(v, LIMITS.short)),
  };
}

// ---------------------------------------------------------------------------------------------------
// Recommendations
// ---------------------------------------------------------------------------------------------------

/** Ref lists offered to the model (built from real catalog rows). */
export interface RecommendationRefs {
  plantRefs: readonly string[];
  materialRefs: readonly string[];
  serviceRefs: readonly string[];
}

/** An enum schema of refs; empty lists become a placeholder that `maxItems: 0` keeps unused. */
function refEnum(refs: readonly string[]) {
  return refs.length > 0 ? z.enum(refs as [string, ...string[]]) : z.enum(['NONE']);
}

/** Strict schema of the recommendation step for this request's candidates. */
export function buildRecommendationSchema(refs: RecommendationRefs) {
  const materialItem = z.object({ ref: refEnum(refs.materialRefs), zone: z.enum(ZONES), reason: text });
  const plantRef = refs.plantRefs.length > 0 ? z.enum(refs.plantRefs as [string, ...string[]]).nullable() : z.null();
  const serviceRef = refs.serviceRefs.length > 0 ? z.enum(refs.serviceRefs as [string, ...string[]]).nullable() : z.null();
  return z.object({
    description: text,
    zones: z.array(z.object({ zone: z.enum(ZONES), sharePercent: z.number().int().min(0).max(100), note: text })),
    materials: refs.materialRefs.length > 0 ? z.array(materialItem) : z.array(materialItem).max(0),
    plants: z.array(z.object({ ref: plantRef, name: text, placement: text, reason: text })),
    tasks: z.array(z.object({ category: z.enum(CATEGORY_SLUGS), serviceRef, title: text, description: text })),
    careTips: z.array(text),
  });
}

/** `text.format` for the recommendation call. */
export function recommendationTextFormat(refs: RecommendationRefs) {
  return zodTextFormat(buildRecommendationSchema(refs), 'garden_recommendations');
}

/** Lenient server-side shape: refs are plain strings, mapped and filtered by the server. */
const LenientRecommendationSchema = z.object({
  description: z.string().min(1),
  zones: z.array(z.object({ zone: z.string(), sharePercent: z.number(), note: z.string().nullable().optional() })),
  materials: z.array(z.object({ ref: z.string().nullable(), zone: z.string(), reason: z.string().nullable().optional() })),
  plants: z.array(z.object({ ref: z.string().nullable(), name: z.string(), placement: z.string().nullable().optional(), reason: z.string().nullable().optional() })),
  tasks: z.array(z.object({ category: z.string(), serviceRef: z.string().nullable(), title: z.string(), description: z.string().nullable().optional() })),
  careTips: z.array(z.string()),
});

/** Validated recommendation (refs still unresolved, unknown values dropped). */
export interface ParsedRecommendation {
  description: string;
  zones: Array<{ zone: Zone; sharePercent: number; note: string }>;
  materials: Array<{ ref: string; zone: Zone; reason: string }>;
  plants: Array<{ ref: string | null; name: string; placement: string; reason: string }>;
  tasks: Array<{ category: CategorySlug; serviceRef: string | null; title: string; description: string }>;
  careTips: string[];
  /** Suggestions dropped because their ref/category was not offered (hallucinations). */
  dropped: number;
}

/** Thrown when model output does not match the expected structure. */
export class MalformedOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MalformedOutputError';
  }
}

/**
 * Validates recommendation JSON. Throws {@link MalformedOutputError} for a broken structure; drops items
 * whose ref is not in `refs` (counted in `dropped`).
 */
export function parseRecommendationOutput(raw: unknown, refs: RecommendationRefs): ParsedRecommendation {
  const parsed = LenientRecommendationSchema.safeParse(raw);
  if (!parsed.success) throw new MalformedOutputError(`Recommendation output does not match the schema: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  const data = parsed.data;
  const plantRefs = new Set(refs.plantRefs);
  const materialRefs = new Set(refs.materialRefs);
  const serviceRefs = new Set(refs.serviceRefs);
  let dropped = 0;

  const materials: ParsedRecommendation['materials'] = [];
  const seenMaterials = new Set<string>();
  for (const item of data.materials) {
    if (!item.ref || !materialRefs.has(item.ref) || seenMaterials.has(item.ref)) {
      dropped += 1;
      continue;
    }
    seenMaterials.add(item.ref);
    materials.push({ ref: item.ref, zone: isZone(item.zone) ? item.zone : 'OTHER', reason: clip(item.reason ?? '', 300) });
  }

  const plants: ParsedRecommendation['plants'] = [];
  const seenPlants = new Set<string>();
  for (const item of data.plants) {
    const name = clip(item.name, 120);
    if (item.ref !== null && !plantRefs.has(item.ref)) {
      // A ref that was never offered: keep the plant only as "not available on Poday Wala yet".
      dropped += 1;
      if (name) plants.push({ ref: null, name, placement: clip(item.placement ?? '', 200), reason: clip(item.reason ?? '', 300) });
      continue;
    }
    const key = item.ref ?? `name:${name.toLowerCase()}`;
    if (!name || seenPlants.has(key)) continue;
    seenPlants.add(key);
    plants.push({ ref: item.ref, name, placement: clip(item.placement ?? '', 200), reason: clip(item.reason ?? '', 300) });
  }

  const tasks: ParsedRecommendation['tasks'] = [];
  for (const item of data.tasks) {
    if (!isCategorySlug(item.category)) {
      dropped += 1;
      continue;
    }
    let serviceRef = item.serviceRef;
    if (serviceRef !== null && !serviceRefs.has(serviceRef)) {
      dropped += 1;
      serviceRef = null;
    }
    tasks.push({ category: item.category, serviceRef, title: clip(item.title, 120), description: clip(item.description ?? '', 400) });
  }

  const zones: ParsedRecommendation['zones'] = [];
  for (const item of data.zones) {
    if (!isZone(item.zone) || !Number.isFinite(item.sharePercent)) continue;
    const share = Math.max(0, Math.min(100, Math.round(item.sharePercent)));
    const existing = zones.find((z) => z.zone === item.zone);
    if (existing) existing.sharePercent = Math.min(100, existing.sharePercent + share);
    else zones.push({ zone: item.zone, sharePercent: share, note: clip(item.note ?? '', 200) });
  }

  return {
    description: clip(data.description, 1200),
    zones,
    materials: materials.slice(0, 30),
    plants: plants.slice(0, 20),
    tasks: tasks.slice(0, 15),
    careTips: data.careTips.map((tip) => clip(tip, 300)).filter(Boolean).slice(0, 8),
    dropped,
  };
}
