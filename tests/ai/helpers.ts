/**
 * AI slice test helpers: a fake OpenAI client (records every request; scripted answers and errors), AI
 * configuration switches, catalog/rate-card fixtures in Islamabad, and factories for media, credits and
 * READY sessions. Never calls OpenAI.
 */
import { randomBytes } from 'node:crypto';

import sharp from 'sharp';

import { prisma, type AiCreditWallet, type MediaAsset, type MediaVisibility, type User } from '../../src/lib/db';
import { generateRef } from '../../src/lib/refs';
import { setAiConfigForTests, type AiConfig } from '../../src/modules/ai/config';
import { setOpenAiClientForTests, type OpenAiClientLike } from '../../src/modules/ai/openai-client';
import { waitForAiQueueIdle } from '../../src/modules/ai/pipeline';
import type { DesignDetails } from '../../src/modules/ai/schemas';
import { simulatedAnalysis } from '../../src/modules/ai/simulator';
import type { GardenAnalysis } from '../../src/modules/ai/structured';
import { saveUpload } from '../../src/modules/media/service';
import { createProduct, createSupplier, getCity, getUnit, makeJpeg } from '../helpers';

export { waitForAiQueueIdle };

/** A brief that touches lawn, pavers, plants, lights and a fountain. */
export function designDetails(overrides: Partial<DesignDetails> = {}): DesignDetails {
  return {
    spaceType: 'backyard',
    dimensions: { lengthFt: 40, widthFt: 25 },
    style: 'modern',
    plantPreferences: ['flowering'],
    grass: 'natural',
    paving: 'interlocking_pavers',
    tiles: 'none',
    lighting: 'solar_lights',
    waterFeatures: 'fountain',
    maintenance: 'low',
    notes: undefined,
    ...overrides,
  };
}

/** Live OpenAI mode against the fake client (no delays, no backoff). */
export function useOpenAiMode(fake: FakeOpenAI, overrides: Partial<AiConfig> = {}): AiConfig {
  setOpenAiClientForTests(fake as unknown as OpenAiClientLike);
  return setAiConfigForTests({ mode: 'openai', apiKey: 'sk-test-0123456789abcdefghijklmnop', simulatorDelayMs: 0, retryBaseDelayMs: 0, ...overrides });
}

/** Dev simulator mode (no delays). */
export function useSimulatorMode(overrides: Partial<AiConfig> = {}): AiConfig {
  setOpenAiClientForTests(null);
  return setAiConfigForTests({ mode: 'simulator', simulatorDelayMs: 0, retryBaseDelayMs: 0, ...overrides });
}

/** Neither OpenAI nor the simulator. */
export function useDisabledMode(): AiConfig {
  setOpenAiClientForTests(null);
  return setAiConfigForTests({ mode: 'disabled', apiKey: null });
}

/** Restores the boot configuration and the real client. */
export function resetAiMode(): void {
  setOpenAiClientForTests(null);
  setAiConfigForTests(null);
}

// ---------------------------------------------------------------------------------------------------
// Fake OpenAI client
// ---------------------------------------------------------------------------------------------------

export interface RecordedCall {
  api: 'images.edit' | 'responses.create' | 'moderations.create';
  body: Record<string, unknown>;
  options: { timeout?: number; maxRetries?: number; headers?: Record<string, string> } | undefined;
}

type Json = Record<string, unknown>;

/** Refs offered in a recommendation request (read from its strict JSON schema). */
export interface OfferedRefs {
  plantRefs: string[];
  materialRefs: string[];
  serviceRefs: string[];
}

export const SAMPLE_IMAGE_USAGE = {
  input_tokens: 2536,
  input_tokens_details: { image_tokens: 1536, text_tokens: 1000 },
  output_tokens: 1629,
  output_tokens_details: { image_tokens: 1629, text_tokens: 0 },
  total_tokens: 4165,
};
/** 1000×5 + 1536×8 + 1629×30 = 66,158 µ$ (openai.md §9.5 example). */
export const SAMPLE_IMAGE_COST_MICROS = 66_158;

export const SAMPLE_TEXT_USAGE = {
  input_tokens: 5000,
  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 2000, cache_write_tokens_details: { ttl_30m_tokens: 2000, ttl_12h_tokens: 0 } },
  output_tokens: 2500,
  output_tokens_details: { reasoning_tokens: 900 },
  total_tokens: 7500,
};
/** 3000×1 + 2000×1.25 + 2500×5 = 18,000 µ$ (openai.md §9.5 example). */
export const SAMPLE_TEXT_COST_MICROS = 18_000;

function enumAt(schema: unknown, path: string[]): string[] {
  let node: unknown = schema;
  for (const key of path) node = node && typeof node === 'object' ? (node as Json)[key] : undefined;
  if (!node || typeof node !== 'object') return [];
  const direct = (node as Json).enum;
  if (Array.isArray(direct)) return direct.filter((v): v is string => typeof v === 'string' && v !== 'NONE');
  const anyOf = (node as Json).anyOf;
  if (Array.isArray(anyOf)) return anyOf.flatMap((option) => (option && typeof option === 'object' && Array.isArray((option as Json).enum) ? ((option as Json).enum as unknown[]) : [])).filter((v): v is string => typeof v === 'string' && v !== 'NONE');
  return [];
}

/** Reads the candidate refs from a recommendation request body. */
export function offeredRefs(body: Json): OfferedRefs {
  const schema = ((body.text as Json | undefined)?.format as Json | undefined)?.schema;
  return {
    materialRefs: enumAt(schema, ['properties', 'materials', 'items', 'properties', 'ref']),
    plantRefs: enumAt(schema, ['properties', 'plants', 'items', 'properties', 'ref']),
    serviceRefs: enumAt(schema, ['properties', 'tasks', 'items', 'properties', 'serviceRef']),
  };
}

/** Zone for a candidate material type (subcategory name) offered in the request context. */
function zoneForType(type: unknown): string {
  const t = String(type ?? '').toLowerCase();
  if (t.includes('grass')) return 'LAWN';
  if (t.includes('paver') || t.includes('light') || t.includes('stepping')) return 'PATHS';
  if (t.includes('fountain') || t.includes('pond') || t.includes('water')) return 'WATER_FEATURE';
  if (t.includes('tile')) return 'PATIO';
  return 'OTHER';
}

/** A valid recommendation that also contains hallucinated refs (M99, P77), a non-catalog plant and an invented category. */
export function defaultRecommendation(refs: OfferedRefs, body?: Json): Json {
  const input = (body?.input as Array<{ content?: Array<{ type?: string; text?: string }> }> | undefined) ?? [];
  const contextText = input[1]?.content?.[0]?.text;
  const context = contextText ? (JSON.parse(contextText) as { candidates?: { materials?: Array<{ ref: string; type?: string }> } }) : {};
  const typeOf = new Map((context.candidates?.materials ?? []).map((m) => [m.ref, m.type]));
  return {
    description: 'A modern lawn with paver paths, flowering beds, solar lights and a fountain.',
    zones: [
      { zone: 'LAWN', sharePercent: 50, note: 'Central lawn' },
      { zone: 'PLANTING_BEDS', sharePercent: 25, note: 'Beds along the walls' },
      { zone: 'PATHS', sharePercent: 20, note: 'Paver path to the gate' },
      { zone: 'WATER_FEATURE', sharePercent: 5, note: 'Fountain' },
    ],
    materials: [
      ...refs.materialRefs.map((ref) => ({ ref, zone: zoneForType(typeOf.get(ref)), reason: 'Matches the design' })),
      { ref: 'M99', zone: 'PATHS', reason: 'Hallucinated product' },
    ],
    plants: [
      ...refs.plantRefs.map((ref) => ({ ref, name: 'Catalog plant', placement: 'Beds', reason: 'Colour' })),
      { ref: 'P77', name: 'Hallucinated plant', placement: 'Beds', reason: 'Invented' },
      { ref: null, name: 'Jasmine (motia)', placement: 'Near seating', reason: 'Fragrance' },
    ],
    tasks: [
      { category: 'plants-soft-landscaping', serviceRef: refs.serviceRefs[0] ?? null, title: 'Planting', description: 'Plant the beds.' },
      { category: 'pavers-hard-landscaping', serviceRef: null, title: 'Paths', description: 'Lay the paver path.' },
      { category: 'not-a-category', serviceRef: null, title: 'Invented', description: 'Dropped.' },
    ],
    careTips: ['Water early in the morning.'],
  };
}

/** A usable analysis (the simulator's sample, which matches the strict schema). */
export function sampleAnalysis(overrides: Partial<GardenAnalysis> = {}): GardenAnalysis {
  return { ...simulatedAnalysis({ spaceType: 'backyard', cityName: 'Islamabad' }), summary: 'A sunny backyard with a lawn and boundary walls.', ...overrides };
}

/** Builds an SDK-style APIError (status + error body + headers). */
export async function apiError(status: number, error: Json, headers: Record<string, string> = {}): Promise<Error> {
  const { default: OpenAI } = await import('openai');
  return OpenAI.APIError.generate(status, { error }, undefined, new Headers({ 'x-request-id': `req_err_${status}`, ...headers }));
}

/** Fake OpenAI client: records requests, answers from scripts, throws queued errors. */
export class FakeOpenAI {
  readonly calls: RecordedCall[] = [];
  moderationFlagged = false;
  analysis: () => unknown = () => sampleAnalysis();
  recommendation: (refs: OfferedRefs, body: Json) => unknown = (refs, body) => defaultRecommendation(refs, body);
  /** Errors thrown by the next images.edit calls (in order). */
  imageErrors: unknown[] = [];
  /** Errors thrown by the next responses.create calls (in order). */
  responseErrors: unknown[] = [];
  imageUsage: Json = SAMPLE_IMAGE_USAGE;
  textUsage: Json = SAMPLE_TEXT_USAGE;

  callsOf(api: RecordedCall['api']): RecordedCall[] {
    return this.calls.filter((c) => c.api === api);
  }

  readonly images = {
    edit: async (body: Json, options?: RecordedCall['options']) => {
      this.calls.push({ api: 'images.edit', body, options });
      const error = this.imageErrors.shift();
      if (error) throw error;
      const [width, height] = String(body.size).split('x').map(Number);
      const buffer = await sharp({ create: { width: width ?? 1024, height: height ?? 1024, channels: 3, background: { r: 40, g: 150, b: 60 } } })
        .jpeg({ quality: 80 })
        .toBuffer();
      return { created: 1795000000, data: [{ b64_json: buffer.toString('base64') }], output_format: 'jpeg', size: body.size, usage: this.imageUsage, _request_id: `req_img_${this.calls.length}` };
    },
  };

  readonly responses = {
    create: async (body: Json, options?: RecordedCall['options']) => {
      this.calls.push({ api: 'responses.create', body, options });
      const error = this.responseErrors.shift();
      if (error) throw error;
      const name = ((body.text as Json | undefined)?.format as Json | undefined)?.name;
      const payload = name === 'garden_analysis' ? this.analysis() : this.recommendation(offeredRefs(body), body);
      const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
      return {
        id: `resp_${this.calls.length}`,
        object: 'response',
        status: 'completed',
        output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }],
        output_text: text,
        usage: this.textUsage,
        _request_id: `req_txt_${this.calls.length}`,
      };
    },
  };

  readonly moderations = {
    create: async (body: Json, options?: RecordedCall['options']) => {
      this.calls.push({ api: 'moderations.create', body, options });
      return {
        id: 'modr_1',
        model: 'omni-moderation-latest',
        results: [{ flagged: this.moderationFlagged, categories: { violence: this.moderationFlagged, harassment: false }, category_scores: {}, category_applied_input_types: {} }],
        _request_id: `req_mod_${this.calls.length}`,
      };
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// Data factories
// ---------------------------------------------------------------------------------------------------

/** Seeded AI package by code. */
export async function getPackage(code: 'INTRO' | 'BASIC' | 'MULTI' | 'PREMIUM') {
  return prisma.aiPackage.findUniqueOrThrow({ where: { code } });
}

/** A real stored AI_ORIGINAL photo (private) owned by `userId`. */
export async function createAiOriginal(userId: string, options: { width?: number; height?: number } = {}): Promise<MediaAsset> {
  return saveUpload({ ownerUserId: userId, kind: 'AI_ORIGINAL', buffer: await makeJpeg({ width: options.width ?? 1200, height: options.height ?? 900 }) });
}

/** A media row without a file (ownership/kind/visibility validation tests). */
export async function createMediaRow(userId: string, kind: MediaAsset['kind'], visibility: MediaVisibility): Promise<MediaAsset> {
  return prisma.mediaAsset.create({
    data: {
      ownerUserId: userId,
      kind,
      visibility,
      storageKey: `${randomBytes(16).toString('hex')}.jpg`,
      mimeType: 'image/jpeg',
      size: 1000,
      width: 800,
      height: 600,
      sha256: randomBytes(32).toString('hex'),
    },
  });
}

/** Adds credits to a wallet (ADMIN_ADJUST). */
export async function giveCredits(userId: string, credits: { generation?: number; edit?: number }): Promise<AiCreditWallet> {
  const generation = credits.generation ?? 0;
  const edit = credits.edit ?? 0;
  await prisma.aiCreditTxn.create({ data: { userId, kind: 'ADMIN_ADJUST', generationDelta: generation, editDelta: edit, note: 'test credits' } });
  return prisma.aiCreditWallet.upsert({
    where: { userId },
    create: { userId, generationCredits: generation, editCredits: edit },
    update: { generationCredits: { increment: generation }, editCredits: { increment: edit } },
  });
}

/** Wallet balances (zeros when none). */
export async function walletOf(userId: string): Promise<{ generationCredits: number; editCredits: number; reportCredits: number }> {
  return (await prisma.aiCreditWallet.findUnique({ where: { userId } })) ?? { generationCredits: 0, editCredits: 0, reportCredits: 0 };
}

/** A READY session (photo + analysis) created directly in the database. */
export async function createReadySession(user: User, options: { details?: Partial<DesignDetails>; citySlug?: string; analysis?: GardenAnalysis } = {}) {
  const city = await getCity(options.citySlug ?? 'islamabad');
  const media = await createAiOriginal(user.id);
  return prisma.aiDesignSession.create({
    data: {
      ref: generateRef('AID'),
      userId: user.id,
      originalMediaId: media.id,
      consentAt: new Date(),
      consentVersion: 'test',
      cityId: city.id,
      details: designDetails(options.details) as unknown as object,
      analysis: (options.analysis ?? sampleAnalysis()) as unknown as object,
      status: 'READY',
    },
    include: { originalMedia: true },
  });
}

/** Purchasable catalog in Islamabad (+ one Lahore-only and one inactive product) and indicative rate cards. */
export async function createCatalogFixtures() {
  const { supplier } = await createSupplier({ citySlug: 'islamabad', businessName: 'Test Nursery & Pavers' });
  const grass = await createProduct({ supplierId: supplier.id, name: 'Lawn grass sod', categorySlug: 'plants-soft-landscaping', subcategorySlug: 'lawn-grass', unitCode: 'PER_SQ_FT', price: 45, minOrderQty: 50, stepQty: 10, stockQuantity: 10_000 });
  const rose = await createProduct({ supplierId: supplier.id, name: 'Desi rose plant', categorySlug: 'plants-soft-landscaping', subcategorySlug: 'flowering-plants', unitCode: 'PER_PLANT', price: 450 });
  const pavers = await createProduct({ supplierId: supplier.id, name: 'Interlocking paver 60 mm', categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', unitCode: 'PER_SQ_FT', price: 85, minOrderQty: 100, stepQty: 10, stockQuantity: 20_000 });
  const light = await createProduct({ supplierId: supplier.id, name: 'Solar stake light', categorySlug: 'outdoor-structures-decor', subcategorySlug: 'solar-lights', unitCode: 'PER_PIECE', price: 1400 });
  const fountain = await createProduct({ supplierId: supplier.id, name: 'Three-tier fountain', categorySlug: 'irrigation-water-features', subcategorySlug: 'water-fountains', unitCode: 'PER_PIECE', price: 38_000 });
  const inactive = await createProduct({ supplierId: supplier.id, name: 'Hidden rose', categorySlug: 'plants-soft-landscaping', subcategorySlug: 'flowering-plants', unitCode: 'PER_PLANT', price: 300, status: 'INACTIVE' });
  const { supplier: lahoreSupplier } = await createSupplier({ citySlug: 'lahore', businessName: 'Lahore Only Supplier' });
  const lahoreOnly = await createProduct({ supplierId: lahoreSupplier.id, name: 'Lahore palm', categorySlug: 'plants-soft-landscaping', subcategorySlug: 'outdoor-plants', unitCode: 'PER_PLANT', price: 900 });

  const unit = async (code: string) => (await getUnit(code)).id;
  const cards = [
    { key: 'ground_leveling', label: 'Ground leveling', unit: 'PER_SQ_FT', rate: 12, minCharge: 10_000 },
    { key: 'grass_installation', label: 'Lawn grass installation', unit: 'PER_SQ_FT', rate: 18, minCharge: 8_000 },
    { key: 'paver_installation', label: 'Paver installation', unit: 'PER_SQ_FT', rate: 45, minCharge: 15_000 },
    { key: 'plant_installation', label: 'Planting', unit: 'PER_PLANT', rate: 150, minCharge: 3_000 },
    { key: 'light_installation', label: 'Light fixture installation', unit: 'PER_PIECE', rate: 1_200, minCharge: null },
    { key: 'material_transport', label: 'Material transport', unit: 'PER_TRUCKLOAD', rate: 6_500, minCharge: null },
  ];
  for (const card of cards) {
    await prisma.rateCard.create({ data: { key: card.key, label: card.label, unitId: await unit(card.unit), rate: card.rate, minCharge: card.minCharge, source: 'ADMIN', active: true } });
  }
  return { supplier, grass, rose, pavers, light, fountain, inactive, lahoreOnly };
}
