/**
 * Development AI simulator - OWNER: AI (ARCHITECTURE.md §2 rule 4; openai.md §6.2).
 *
 * Active only when NODE_ENV !== "production" AND AI_SIMULATOR_ENABLED=true (src/modules/ai/config.ts; the
 * server also refuses to boot in production with the flag on). It goes through the same pipeline, storage,
 * credit and cost-accounting code paths as the real engine, but:
 *   - images are a clearly watermarked derivative of the customer's photo ("TEST MODE - simulated design -
 *     configure OPENAI_API_KEY");
 *   - the photo analysis and the recommendations are deterministic samples built from the customer's
 *     answers - recommendations still pick ONLY real catalog candidates of the session city;
 *   - every AiRequest is recorded with model "poday-wala-simulator" and cost 0; results are isSimulated.
 * Moderation is simulated too: text containing "TEST_FLAG" is flagged, so the rejection path can be tried.
 */
import type { AiOperation } from '../../lib/db';
import type { AiConfig } from './config';
import type { AiEngine, CallContext, RecommendInput } from './engine';
import { defaultZoneSplit } from './estimate';
import { prepareEditInput, renderSimulatedDesign } from './images';
import { SPACE_TYPES, STYLES, isNoWork, optionLabel, type CategorySlug, type Zone } from './options';
import type { GardenAnalysis, ParsedRecommendation } from './structured';
import { normalizeAnalysis } from './structured';
import { SIMULATOR_MODEL, recordAiRequest } from './usage';
import { sleep } from './util';

async function recordSimulated(ctx: CallContext, operation: AiOperation, endpoint: string, started: number, imageCount: number): Promise<void> {
  await recordAiRequest({
    userId: ctx.userId,
    sessionId: ctx.sessionId,
    generationId: ctx.generationId,
    operation,
    model: SIMULATOR_MODEL,
    endpoint: `simulator:${endpoint}`,
    status: 'SUCCEEDED',
    usage: null,
    imageCount,
    latencyMs: performance.now() - started,
    simulated: true,
  });
}

/** Deterministic TEST MODE analysis built from the customer's answers. */
export function simulatedAnalysis(input: { spaceType: string; cityName: string }): GardenAnalysis {
  const space = optionLabel(SPACE_TYPES, input.spaceType).toLowerCase();
  const sceneType: GardenAnalysis['visibleArea']['sceneType'] =
    input.spaceType === 'front_garden'
      ? 'FRONT_YARD'
      : input.spaceType === 'rooftop'
        ? 'ROOFTOP'
        : input.spaceType === 'patio' || input.spaceType === 'seating_area'
          ? 'COURTYARD'
          : input.spaceType === 'driveway'
            ? 'DRIVEWAY'
            : input.spaceType === 'farmhouse'
              ? 'FARMHOUSE_GROUNDS'
              : input.spaceType === 'empty_area'
                ? 'EMPTY_PLOT'
                : 'BACK_YARD';
  return normalizeAnalysis({
    usable: true,
    unusableReason: null,
    peopleVisible: 'NONE',
    summary: `TEST MODE sample analysis (no real AI was used): an outdoor ${space} in ${input.cityName} with room for a new garden layout.`,
    visibleArea: {
      description: `Simulated description of the ${space}.`,
      sceneType,
      cameraView: 'GROUND_LEVEL',
      estimatedAreaSqft: { min: null, max: null, confidence: 'LOW' },
    },
    existingLayout: { groundSurface: 'MIXED', description: 'Simulated: mixed soil and hard surfaces.' },
    visiblePlants: [],
    structuresToPreserve: [
      { type: 'HOUSE_FACADE', location: 'background', note: 'Simulated: keep the house exactly as it is.' },
      { type: 'BOUNDARY_WALL', location: 'edges of the photo', note: 'Simulated: keep the boundary walls.' },
    ],
    currentPaving: { present: false, material: null, condition: null, description: 'Simulated: no paving assessed.' },
    landscapingZones: [],
    designOpportunities: ['Simulated: add planting beds along the walls.', 'Simulated: create a clear path to the entrance.'],
    constraints: ['Simulated: check drainage before paving.'],
    lightAndOrientation: null,
    measurementCaveats: ['TEST MODE: no measurement was taken from the photo.'],
    editConstraints: ['Keep the house, walls, doors and windows unchanged.'],
  });
}

const SERVICE_NAME_HINTS: Partial<Record<CategorySlug, string[]>> = {
  'plants-soft-landscaping': ['Plant installation', 'Lawn grass installation', 'Artificial grass installation'],
  'pavers-hard-landscaping': ['Paver installation', 'Garden pathway construction', 'Driveway paving'],
  'outdoor-tiling-flooring': ['Tile installation'],
  'groundwork-leveling': ['Ground leveling'],
  'irrigation-water-features': ['Fountain installation', 'Drip irrigation installation', 'Sprinkler system installation'],
  'outdoor-structures-decor': ['Outdoor lighting installation', 'Decorative stone installation'],
};

/** Deterministic TEST MODE recommendations - only real candidates of the request. */
export function simulatedRecommendation(input: Pick<RecommendInput, 'details' | 'plants' | 'materials' | 'services' | 'styleLabel' | 'spaceLabel'>): ParsedRecommendation {
  const { details } = input;
  const pick = (subs: string[]) => input.materials.find((m) => m.subcategorySlug !== null && subs.includes(m.subcategorySlug)) ?? null;
  const materials: ParsedRecommendation['materials'] = [];
  const add = (subs: string[], zone: Zone, reason: string) => {
    const product = pick(subs);
    if (product && !materials.some((m) => m.ref === product.ref)) materials.push({ ref: product.ref, zone, reason: `TEST MODE sample: ${reason}` });
  };
  if (details.grass === 'natural') add(['lawn-grass'], 'LAWN', 'natural lawn as requested');
  if (details.grass === 'artificial') add(['artificial-grass'], 'LAWN', 'artificial lawn as requested');
  if (details.spaceType === 'driveway' && !isNoWork(details.paving)) add(['concrete-pavers', 'interlocking-pavers'], 'DRIVEWAY', 'heavy-duty pavers for the driveway');
  const pavingSubs: Record<string, string[]> = {
    interlocking_pavers: ['interlocking-pavers'],
    concrete_pavers: ['concrete-pavers'],
    natural_stone: ['natural-stone-paving'],
    stepping_stones: ['stepping-stones'],
  };
  if (pavingSubs[details.paving]) add(pavingSubs[details.paving] ?? [], 'PATHS', 'paths in the paving you chose');
  if (details.paving === 'gravel') add(['decorative-stones'], 'GRAVEL_DECOR', 'gravel areas');
  const tileSubs: Record<string, string[]> = {
    porcelain: ['porcelain-tiles', 'outdoor-floor-tiles', 'patio-tiles'],
    ceramic: ['ceramic-tiles', 'outdoor-floor-tiles', 'patio-tiles'],
    anti_slip: ['anti-slip-tiles', 'poolside-tiles'],
    natural_stone: ['natural-stone-flooring', 'patio-tiles'],
  };
  if (tileSubs[details.tiles]) add(tileSubs[details.tiles] ?? [], 'PATIO', 'seating area tiles');
  if (!isNoWork(details.lighting)) add(details.lighting === 'solar_lights' ? ['solar-lights'] : ['outdoor-lighting', 'solar-lights'], 'PATHS', 'lights along the paths');
  if (!isNoWork(details.waterFeatures)) add(['water-fountains', 'decorative-ponds', 'garden-waterfalls', 'water-features'], 'WATER_FEATURE', 'water feature as requested');
  add(['compost'], 'PLANTING_BEDS', 'compost to improve the soil in the beds');

  const plants: ParsedRecommendation['plants'] = input.plants.slice(0, 3).map((p) => ({ ref: p.ref, name: p.name, placement: 'Planting beds', reason: 'TEST MODE sample plant from the catalog' }));
  if (!input.plants.some((p) => /jasmine|motia/i.test(p.name))) {
    plants.push({ ref: null, name: 'Jasmine (motia)', placement: 'Near the seating area', reason: 'TEST MODE sample: fragrant climber' });
  }

  const categories = new Set<CategorySlug>(['groundwork-leveling']);
  if (plants.length) categories.add('plants-soft-landscaping');
  for (const m of materials) {
    const product = input.materials.find((c) => c.ref === m.ref);
    if (product) categories.add(product.categorySlug as CategorySlug);
  }
  const tasks: ParsedRecommendation['tasks'] = [...categories].map((category) => {
    const hints = SERVICE_NAME_HINTS[category] ?? [];
    const service = input.services.find((s) => s.categorySlug === category && hints.includes(s.name)) ?? input.services.find((s) => s.categorySlug === category) ?? null;
    return {
      category,
      serviceRef: service?.ref ?? null,
      title: service ? service.name : 'Landscaping work',
      description: 'TEST MODE sample task.',
    };
  });

  return {
    description: `TEST MODE - simulated design: a ${input.styleLabel.toLowerCase()} ${input.spaceLabel.toLowerCase()} concept. No real AI was used; configure OPENAI_API_KEY for real designs.`,
    zones: defaultZoneSplit(details).map((z) => ({ ...z, note: 'Simulated layout' })),
    materials,
    plants,
    tasks,
    careTips: ['TEST MODE sample tip: water early in the morning during summer.', 'TEST MODE sample tip: mulch the beds before the hot season.'],
    dropped: 0,
  };
}

/** Creates the dev simulator engine. */
export function createSimulatorEngine(config: AiConfig): AiEngine {
  const delay = () => sleep(config.simulatorDelayMs);
  return {
    name: 'simulator',
    simulated: true,
    imageModel: SIMULATOR_MODEL,

    async moderate(input) {
      const started = performance.now();
      const flagged = Boolean(input.text && /TEST_FLAG/i.test(input.text));
      await recordSimulated(input, 'MODERATION', '/v1/moderations', started, input.imageJpeg ? 1 : 0);
      return { flagged, categories: flagged ? ['simulated'] : [] };
    },

    async analyze(input) {
      const started = performance.now();
      await delay();
      const analysis = simulatedAnalysis({ spaceType: input.details.spaceType, cityName: input.cityName });
      await recordSimulated(input, 'VISION_ANALYSIS', '/v1/responses', started, 1);
      return analysis;
    },

    async render(input) {
      const started = performance.now();
      await delay();
      const base = await prepareEditInput(input.primary, input.size);
      const buffer = await renderSimulatedDesign(base, input.size, input.caption);
      await recordSimulated(input, 'IMAGE_EDIT', '/v1/images/edits', started, 1);
      return { buffer, width: input.size.width, height: input.size.height, size: input.size };
    },

    async recommend(input) {
      const started = performance.now();
      await delay();
      const result = simulatedRecommendation(input);
      await recordSimulated(input, 'RECOMMENDATION', '/v1/responses', started, 1);
      return result;
    },
  };
}

/** Style label helper for captions. */
export function styleLabelOf(style: string): string {
  return optionLabel(STYLES, style);
}
