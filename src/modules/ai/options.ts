/**
 * AI Garden Designer - fixed option lists (OWNER: AI).
 *
 * Every customer choice that reaches a prompt is an enum value from this file (never free text), so the
 * server controls the wording of every prompt (docs/integrations/openai.md §13.14 "prompt injection").
 * The app reads these lists from GET /api/v1/ai/config.
 */

/** One selectable option. `prompt` is the wording used inside the server-built prompts. */
export interface AiOption<V extends string = string> {
  value: V;
  label: string;
  description?: string;
  prompt: string;
}

function values<V extends string>(options: readonly AiOption<V>[]): [V, ...V[]] {
  const list = options.map((option) => option.value);
  if (list.length === 0) throw new Error('Option lists must not be empty');
  return list as [V, ...V[]];
}

export const SPACE_TYPES = [
  { value: 'backyard', label: 'Backyard', prompt: 'backyard garden' },
  { value: 'front_garden', label: 'Front garden', prompt: 'front garden' },
  { value: 'farmhouse', label: 'Farmhouse grounds', prompt: 'farmhouse garden' },
  { value: 'empty_area', label: 'Empty plot / open area', prompt: 'empty open outdoor area' },
  { value: 'rooftop', label: 'Rooftop', prompt: 'rooftop terrace' },
  { value: 'patio', label: 'Patio / courtyard', prompt: 'patio courtyard' },
  { value: 'driveway', label: 'Driveway / car porch', prompt: 'driveway and car porch' },
  { value: 'seating_area', label: 'Outdoor seating area', prompt: 'outdoor seating area' },
] as const satisfies readonly AiOption[];
export type SpaceType = (typeof SPACE_TYPES)[number]['value'];
export const SPACE_TYPE_VALUES = values(SPACE_TYPES);

export const STYLES = [
  { value: 'modern', label: 'Modern', description: 'Clean lines, geometric beds and neutral paving.', prompt: 'modern style with clean lines, geometric planting beds and neutral paving' },
  { value: 'minimal', label: 'Minimal', description: 'Calm, uncluttered and easy to keep tidy.', prompt: 'minimal, uncluttered style with a few well-chosen plants' },
  { value: 'mughal', label: 'Mughal', description: 'Symmetry, a central axis, water and stone.', prompt: 'Mughal-inspired style with symmetry, a central axis, stone edging and a classic water element' },
  { value: 'traditional', label: 'Traditional desi', description: 'Brick, terracotta, roses and shade.', prompt: 'traditional Pakistani courtyard style with brick or terracotta, flowering borders and shade' },
  { value: 'cottage', label: 'Cottage', description: 'Lush, informal flower borders.', prompt: 'informal cottage style with lush flower borders' },
  { value: 'tropical', label: 'Tropical', description: 'Palms and large green foliage.', prompt: 'lush tropical style with palms and large-leaf foliage' },
  { value: 'mediterranean', label: 'Mediterranean', description: 'Gravel, terracotta pots and hardy plants.', prompt: 'Mediterranean style with gravel, terracotta pots and drought-tolerant planting' },
  { value: 'zen', label: 'Japanese / Zen', description: 'Stepping stones, gravel and pruned shrubs.', prompt: 'calm Japanese-inspired style with stepping stones, raked gravel and neatly pruned shrubs' },
  { value: 'low_water', label: 'Low-water', description: 'Water-wise planting for hot summers.', prompt: 'water-wise xeriscape style with gravel and drought-tolerant plants' },
  { value: 'family', label: 'Family & play', description: 'Open lawn, shaded seating, safe paths.', prompt: 'practical family style with an open lawn, shaded seating and safe paths' },
  { value: 'formal', label: 'Formal', description: 'Clipped hedges and straight paths.', prompt: 'formal symmetrical style with clipped hedges and straight paths' },
  { value: 'rustic', label: 'Rustic farmhouse', description: 'Natural materials and relaxed planting.', prompt: 'rustic farmhouse style with natural stone, timber and relaxed planting' },
] as const satisfies readonly AiOption[];
export type DesignStyle = (typeof STYLES)[number]['value'];
export const STYLE_VALUES = values(STYLES);

export const PLANT_PREFERENCES = [
  { value: 'flowering', label: 'Flowering plants', prompt: 'flowering plants' },
  { value: 'roses', label: 'Roses', prompt: 'roses' },
  { value: 'shade_trees', label: 'Shade trees', prompt: 'shade trees' },
  { value: 'fruit_trees', label: 'Fruit trees', prompt: 'fruit trees' },
  { value: 'hedges', label: 'Hedges', prompt: 'hedges' },
  { value: 'palms', label: 'Palms', prompt: 'palms' },
  { value: 'climbers', label: 'Climbers', prompt: 'climbing plants' },
  { value: 'succulents', label: 'Succulents & cacti', prompt: 'succulents' },
  { value: 'herbs_vegetables', label: 'Herbs & vegetables', prompt: 'a small herb and vegetable patch' },
  { value: 'low_water_plants', label: 'Low-water plants', prompt: 'drought-tolerant plants' },
] as const satisfies readonly AiOption[];
export type PlantPreference = (typeof PLANT_PREFERENCES)[number]['value'];
export const PLANT_PREFERENCE_VALUES = values(PLANT_PREFERENCES);

export const GRASS_OPTIONS = [
  { value: 'natural', label: 'Natural grass', prompt: 'a natural green lawn' },
  { value: 'artificial', label: 'Artificial grass', prompt: 'artificial grass' },
  { value: 'none', label: 'No grass', prompt: 'no lawn' },
  { value: 'keep', label: 'Keep my current grass', prompt: 'the existing lawn kept as it is' },
] as const satisfies readonly AiOption[];
export type GrassOption = (typeof GRASS_OPTIONS)[number]['value'];
export const GRASS_VALUES = values(GRASS_OPTIONS);

export const PAVING_OPTIONS = [
  { value: 'interlocking_pavers', label: 'Interlocking pavers', prompt: 'interlocking concrete pavers' },
  { value: 'concrete_pavers', label: 'Concrete pavers', prompt: 'concrete pavers' },
  { value: 'natural_stone', label: 'Natural stone', prompt: 'natural stone paving' },
  { value: 'stepping_stones', label: 'Stepping stones', prompt: 'stepping stones' },
  { value: 'gravel', label: 'Gravel', prompt: 'gravel paths' },
  { value: 'none', label: 'No paving', prompt: 'no new paving' },
  { value: 'keep', label: 'Keep my current paving', prompt: 'the existing paving kept as it is' },
] as const satisfies readonly AiOption[];
export type PavingOption = (typeof PAVING_OPTIONS)[number]['value'];
export const PAVING_VALUES = values(PAVING_OPTIONS);

export const TILE_OPTIONS = [
  { value: 'porcelain', label: 'Porcelain tiles', prompt: 'porcelain outdoor tiles' },
  { value: 'ceramic', label: 'Ceramic tiles', prompt: 'ceramic outdoor tiles' },
  { value: 'anti_slip', label: 'Anti-slip tiles', prompt: 'anti-slip outdoor tiles' },
  { value: 'natural_stone', label: 'Natural stone tiles', prompt: 'natural stone floor tiles' },
  { value: 'none', label: 'No tiles', prompt: 'no outdoor tiles' },
  { value: 'keep', label: 'Keep my current tiles', prompt: 'the existing tiles kept as they are' },
] as const satisfies readonly AiOption[];
export type TileOption = (typeof TILE_OPTIONS)[number]['value'];
export const TILE_VALUES = values(TILE_OPTIONS);

export const LIGHTING_OPTIONS = [
  { value: 'solar_lights', label: 'Solar lights', prompt: 'solar garden lights' },
  { value: 'path_lights', label: 'Path lights', prompt: 'low path lights' },
  { value: 'lamp_posts', label: 'Lamp posts', prompt: 'garden lamp posts' },
  { value: 'spotlights', label: 'Spotlights', prompt: 'spotlights on trees and plants' },
  { value: 'none', label: 'No lighting', prompt: 'no garden lighting' },
  { value: 'keep', label: 'Keep my current lighting', prompt: 'the existing lighting kept as it is' },
] as const satisfies readonly AiOption[];
export type LightingOption = (typeof LIGHTING_OPTIONS)[number]['value'];
export const LIGHTING_VALUES = values(LIGHTING_OPTIONS);

export const WATER_FEATURE_OPTIONS = [
  { value: 'fountain', label: 'Fountain', prompt: 'a fountain' },
  { value: 'pond', label: 'Pond', prompt: 'a small decorative pond' },
  { value: 'waterfall', label: 'Waterfall', prompt: 'a small garden waterfall' },
  { value: 'none', label: 'No water feature', prompt: 'no water feature' },
  { value: 'keep', label: 'Keep my current water feature', prompt: 'the existing water feature kept as it is' },
] as const satisfies readonly AiOption[];
export type WaterFeatureOption = (typeof WATER_FEATURE_OPTIONS)[number]['value'];
export const WATER_FEATURE_VALUES = values(WATER_FEATURE_OPTIONS);

export const MAINTENANCE_OPTIONS = [
  { value: 'low', label: 'Low', description: 'A few minutes a week.', prompt: 'low' },
  { value: 'medium', label: 'Medium', description: 'Regular weekly care.', prompt: 'medium' },
  { value: 'high', label: 'High', description: 'I enjoy gardening often.', prompt: 'high' },
] as const satisfies readonly AiOption[];
export type MaintenanceOption = (typeof MAINTENANCE_OPTIONS)[number]['value'];
export const MAINTENANCE_VALUES = values(MAINTENANCE_OPTIONS);

/** Options that mean "no new work here". */
export function isNoWork(value: string): boolean {
  return value === 'none' || value === 'keep';
}

/** Label of an option value (falls back to the value). */
export function optionLabel(options: readonly AiOption[], value: string | null | undefined): string {
  if (!value) return '';
  return options.find((option) => option.value === value)?.label ?? value;
}

/** Prompt wording of an option value (falls back to the label). */
export function optionPrompt(options: readonly AiOption[], value: string | null | undefined): string {
  if (!value) return '';
  return options.find((option) => option.value === value)?.prompt ?? optionLabel(options, value);
}

// ---------------------------------------------------------------------------------------------------
// Layout zones (recommendations + indicative estimate)
// ---------------------------------------------------------------------------------------------------

export const ZONES = ['LAWN', 'PLANTING_BEDS', 'PATHS', 'PATIO', 'DRIVEWAY', 'GRAVEL_DECOR', 'WATER_FEATURE', 'OTHER'] as const;
export type Zone = (typeof ZONES)[number];

export const ZONE_LABELS: Record<Zone, string> = {
  LAWN: 'Lawn',
  PLANTING_BEDS: 'Planting beds & planters',
  PATHS: 'Paths & walkways',
  PATIO: 'Patio & seating',
  DRIVEWAY: 'Driveway',
  GRAVEL_DECOR: 'Gravel & decorative stones',
  WATER_FEATURE: 'Water feature',
  OTHER: 'Other areas',
};

export function isZone(value: unknown): value is Zone {
  return typeof value === 'string' && (ZONES as readonly string[]).includes(value);
}

/** The 8 main catalog categories (ARCHITECTURE.md §4 "Catalog"). */
export const CATEGORY_SLUGS = [
  'plants-soft-landscaping',
  'pavers-hard-landscaping',
  'outdoor-tiling-flooring',
  'groundwork-leveling',
  'irrigation-water-features',
  'outdoor-structures-decor',
  'garden-maintenance',
  'material-transport-delivery',
] as const;
export type CategorySlug = (typeof CATEGORY_SLUGS)[number];

export function isCategorySlug(value: unknown): value is CategorySlug {
  return typeof value === 'string' && (CATEGORY_SLUGS as readonly string[]).includes(value);
}

/** Honest labels (ARCHITECTURE.md §2 rule 6). */
export const AI_LABELS = {
  concept: 'AI visual concept - not a construction drawing',
  estimate: 'Indicative estimate - not a quotation',
  testMode: 'TEST MODE - simulated design (no real AI was used)',
  notInCatalog: 'Not available on Poday Wala yet',
} as const;

/** Every option list, as served by GET /api/v1/ai/config. */
export function optionLists() {
  const strip = (list: readonly AiOption[]) => list.map(({ value, label, description }) => ({ value, label, ...(description ? { description } : {}) }));
  return {
    spaceTypes: strip(SPACE_TYPES),
    styles: strip(STYLES),
    plantPreferences: strip(PLANT_PREFERENCES),
    grass: strip(GRASS_OPTIONS),
    paving: strip(PAVING_OPTIONS),
    tiles: strip(TILE_OPTIONS),
    lighting: strip(LIGHTING_OPTIONS),
    waterFeatures: strip(WATER_FEATURE_OPTIONS),
    maintenance: strip(MAINTENANCE_OPTIONS),
  };
}
