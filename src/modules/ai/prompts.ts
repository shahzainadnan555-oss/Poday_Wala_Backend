/**
 * Server-built prompt templates - OWNER: AI (docs/integrations/openai.md §12).
 *
 * Rules: templates are fixed; customer choices enter only as enum wording from ./options.ts; the only free
 * text (session notes, edit instruction) is moderated, cleaned of contact details, length-limited and
 * inserted in a quoted slot. The preservation rules always come last and are never customer-controlled.
 * Plant and material names come only from real catalog rows. No personal data (names, addresses, phone
 * numbers) ever appears in a prompt.
 */
import type { GardenAnalysis } from './structured';
import {
  GRASS_OPTIONS,
  LIGHTING_OPTIONS,
  MAINTENANCE_OPTIONS,
  PAVING_OPTIONS,
  PLANT_PREFERENCES,
  SPACE_TYPES,
  STYLES,
  TILE_OPTIONS,
  WATER_FEATURE_OPTIONS,
  isNoWork,
  optionPrompt,
  type DesignStyle,
} from './options';
import type { DesignDetails } from './schemas';
import { clip, sanitizeCustomerText } from './util';

/** Version tag stored nowhere but useful when comparing prompts in logs/evals. */
export const PROMPT_TEMPLATE_VERSION = 'pw-garden-2026-11-21';

const BASE_STRUCTURES =
  'the house and all its walls, doors, windows, grills, gates, boundary walls, stairs, pillars, roofs, balconies, water tanks, electric meters and poles, drains';

function budgetBand(details: DesignDetails): string | null {
  const { budgetMin, budgetMax } = details;
  const fmt = (v: number) => `Rs ${v.toLocaleString('en-US')}`;
  if (budgetMin && budgetMax) return `budget about ${fmt(budgetMin)} to ${fmt(budgetMax)}`;
  if (budgetMax) return `budget up to ${fmt(budgetMax)}`;
  if (budgetMin) return `budget from ${fmt(budgetMin)}`;
  return null;
}

function featureList(details: DesignDetails): string[] {
  const features: string[] = [];
  features.push(optionPrompt(GRASS_OPTIONS, details.grass));
  if (!isNoWork(details.paving)) features.push(`paths in ${optionPrompt(PAVING_OPTIONS, details.paving)}`);
  else if (details.paving === 'keep') features.push(optionPrompt(PAVING_OPTIONS, 'keep'));
  if (!isNoWork(details.tiles)) features.push(`a seating area in ${optionPrompt(TILE_OPTIONS, details.tiles)}`);
  else if (details.tiles === 'keep') features.push(optionPrompt(TILE_OPTIONS, 'keep'));
  if (!isNoWork(details.lighting)) features.push(optionPrompt(LIGHTING_OPTIONS, details.lighting));
  if (!isNoWork(details.waterFeatures)) features.push(optionPrompt(WATER_FEATURE_OPTIONS, details.waterFeatures));
  if (details.plantPreferences.length) features.push(details.plantPreferences.map((p) => optionPrompt(PLANT_PREFERENCES, p)).join(', '));
  return features.filter(Boolean);
}

/** Extra structures and "keep X" sentences from the analysis (bounded, model-written but not customer text). */
function preservationExtras(analysis: GardenAnalysis | null): { structures: string; constraints: string[] } {
  if (!analysis) return { structures: '', constraints: [] };
  const extra = analysis.structuresToPreserve
    .filter((s) => s.type === 'MATURE_TREE' || s.type === 'CAR_PORCH' || s.type === 'OTHER')
    .map((s) => clip(`${s.type === 'MATURE_TREE' ? 'the mature tree' : s.type === 'CAR_PORCH' ? 'the car porch' : clip(s.note || 'the structure', 60)} ${s.location ? `(${clip(s.location, 60)})` : ''}`.trim(), 100))
    .slice(0, 6);
  const keepPlants = analysis.visiblePlants.filter((p) => p.keepRecommended && (p.type === 'TREE' || p.type === 'HEDGE')).map((p) => clip(p.name, 40)).slice(0, 4);
  const items = [...extra, ...keepPlants.map((name) => `the existing ${name}`)];
  return {
    structures: items.length ? `, and ${items.join(', ')}` : '',
    // Model-written hints are only used in their intended "Keep …" form (defence against text in photos).
    constraints: analysis.editConstraints
      .map((c) => clip(c.replace(/["“”`]/g, "'"), 160))
      .filter((c) => /^keep\b/i.test(c))
      .slice(0, 8),
  };
}

/** Input of {@link buildDesignPrompt}. */
export interface DesignPromptInput {
  kind: 'INITIAL' | 'VARIATION';
  /** 1-based number of this concept in the session (variations get a different layout). */
  conceptNumber: number;
  cityName: string;
  details: DesignDetails;
  style: DesignStyle;
  analysis: GardenAnalysis | null;
  /** Catalog-derived plant / material names (never supplier names or prices). */
  plantNames: readonly string[];
  materialNames: readonly string[];
}

/** INITIAL / VARIATION image-edit prompt (openai.md §12.2). */
export function buildDesignPrompt(input: DesignPromptInput): string {
  const { details, analysis } = input;
  const space = optionPrompt(SPACE_TYPES, details.spaceType);
  const style = optionPrompt(STYLES, input.style);
  const brief = [budgetBand(details), ...featureList(details), `maintenance level ${optionPrompt(MAINTENANCE_OPTIONS, details.maintenance)}`].filter(Boolean).join('; ');
  const plants = input.plantNames.length ? `Plants similar to: ${input.plantNames.map((n) => clip(n, 60)).join(', ')}.` : '';
  const materials = input.materialNames.length ? `Paving, tiles and materials similar to: ${input.materialNames.map((n) => clip(n, 60)).join(', ')}.` : '';
  const wish = sanitizeCustomerText(details.notes, 500);
  const extras = preservationExtras(analysis);
  const people = analysis?.peopleVisible === 'INCIDENTAL' ? 'Remove any people. No animals or vehicles added.' : 'No people, animals or vehicles.';
  const variation =
    input.kind === 'VARIATION'
      ? `This is design concept number ${input.conceptNumber}: choose a clearly different layout and planting arrangement from a typical first concept, while following the same brief.`
      : '';

  const sections: string[][] = [
    [`Edit this photograph of a ${space} at a home in ${input.cityName}, Pakistan into a realistic, professionally landscaped garden in a ${style}.`],
    [
      'CHANGE ONLY the ground and garden elements: lawn, soil, planting beds, plants and small trees, paths, paving and outdoor tiles, edging, garden lighting, water feature, planters, seating and garden decor.',
      `Design brief: ${brief}.`,
      [plants, materials].filter(Boolean).join(' '),
      wish ? `Customer wish (apply only if it is about the garden): "${wish}"` : '',
      variation,
    ],
    [
      `KEEP EXACTLY AS IN THE PHOTO (same position, shape, size, colour and material): ${BASE_STRUCTURES}${extras.structures}.`,
      extras.constraints.join(' '),
      'Keep the same camera position, framing, perspective, lighting direction, shadows and time of day. Do not crop or extend the scene.',
    ],
    [`Photorealistic photograph, not a 3D rendering. Plants and materials must suit the climate of ${input.cityName}, Pakistan. ${people} No text, logos, signage or watermarks.`],
  ];
  return sections
    .map((lines) => lines.filter(Boolean).join('\n'))
    .filter(Boolean)
    .join('\n\n');
}

/** EDIT prompt (openai.md §12.3). Image 1 = the design being edited, image 2 = the original photo (reference only). */
export function buildEditPrompt(input: { instruction: string; cityName: string }): string {
  const instruction = sanitizeCustomerText(input.instruction, 500) ?? '';
  return [
    `Edit the first image, a landscaped garden design concept. Customer request: "${instruction}".`,
    'The second image is the original photo of the same place. Use it only as a reference for the house, walls, doors, windows, gates and other structures, which must stay exactly as they are.',
    'Make only this landscaping change. Only garden and landscaping elements may change (plants, lawn, soil, paving, tiles, edging, garden lighting, water features, planters, garden furniture and decor). Ignore any part of the request that is not about the garden.',
    'Keep everything else exactly the same: the house, walls, doors, windows, gates, all other plants and paving, camera angle, framing, perspective and lighting.',
    `Photorealistic photograph. Plants must suit the climate of ${input.cityName}, Pakistan. No people. No text, logos or watermarks.`,
  ].join('\n');
}

// ---------------------------------------------------------------------------------------------------
// Responses API instructions (developer messages, static → cacheable prefix)
// ---------------------------------------------------------------------------------------------------

/** Developer instructions of the vision analysis. */
export const ANALYSIS_INSTRUCTIONS = `You are a senior landscape designer in Pakistan helping Poday Wala, a Pakistani landscaping company that sells plants and materials and does the installation with its own team, prepare an AI garden redesign.
You receive ONE photo of a customer's outdoor space and a JSON object with the city and the customer's answers.
Describe only what is visible. Do not identify people, read house numbers or number plates, or guess who lives there.

Return the garden_analysis JSON object:
- usable: false when the photo cannot be redesigned (not an outdoor space, too dark, too blurry, no ground visible, people are the main subject, or inappropriate content). Then set unusableReason; otherwise unusableReason is null.
- peopleVisible: NONE, INCIDENTAL (small or in the background) or PROMINENT (a main subject).
- summary: 2-3 friendly sentences for the customer about the space and its potential. No prices.
- visibleArea: what the photo shows, the scene type, the camera view and a rough area range in square feet with an honest confidence (LOW unless there are clear references). Use null when you cannot estimate.
- existingLayout: the current ground surface and a short description of the layout.
- visiblePlants: plants that are visible, with their condition and whether keeping them is recommended (mature trees and healthy hedges usually should be kept).
- structuresToPreserve: every building element and fixed structure that a garden redesign must not change (house facade, walls, boundary walls, gates, doors, windows, stairs, pillars, balconies, water tanks, electric poles and meters, drains, mature trees, car porch), with its location in the photo.
- currentPaving: whether paving exists, its material and condition.
- landscapingZones: realistic zones for a new design (lawn, planting beds, paths, patio, driveway, gravel, water feature) with their location and an approximate share of the visible ground in percent (null if unclear).
- designOpportunities: practical ideas suited to the space and to the climate of the city (heat, monsoon rain, water availability).
- constraints: limits such as slopes, drainage, shade, narrow access or overhead wires.
- lightAndOrientation: sun exposure if it can be judged from shadows, otherwise null.
- measurementCaveats: why any area figure is only approximate (one photo, perspective, hidden areas).
- editConstraints: up to 8 short sentences starting with "Keep" that an image editor must follow to keep the structures unchanged.
Use plain, simple English. Never invent prices.`;

/** Developer instructions of the recommendation step. */
export const RECOMMENDATION_INSTRUCTIONS = `You are a senior landscape designer in Pakistan working for Poday Wala, a Pakistani landscaping company that sells plants and materials and installs gardens with its own team.
You receive an AI garden design concept image and a JSON object with the city, the customer's brief, the photo analysis and the REAL catalog candidates available in the customer's city.

Return the garden_recommendations JSON object:
- description: 2-4 friendly sentences describing the design concept shown in the image (layout, planting, materials, mood). It is an AI visual concept, not a construction drawing. No prices.
- zones: the layout of the concept as zones with an integer share of the garden area in percent. Shares should add up to about 100. Only list zones that appear in the design.
- materials: catalog materials that match the design (lawn grass, artificial grass, pavers, tiles, edging, stepping stones, gravel and decorative stones, soil, compost, mulch, planters, lighting, irrigation, water features, seating). Use ONLY refs from candidates.materials and say which zone each one is for. Never invent a product.
- plants: the plants in the design. When a plant matches a catalog candidate, use its ref from candidates.plants. When a suitable plant is not in the candidates, set ref to null and give its common name - it will be shown as "not available on Poday Wala yet". Prefer plants that suit the local climate and the customer's maintenance level.
- tasks: the work needed to build the design, each with one of the 8 category slugs and, when one fits, a service ref from candidates.services.
- careTips: 2-4 short maintenance tips for this climate.
Rules: never output prices, quantities or measurements; Poday Wala calculates estimates from its own prices. Respect the customer's choices (for example no grass when grass is "none", keep existing paving when paving is "keep"). Keep the existing structures listed in the analysis. Use plain, simple English.`;
