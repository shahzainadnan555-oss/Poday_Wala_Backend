/**
 * OpenAI price table and cost formulas - OWNER: AI.
 *
 * Source: docs/integrations/openai.md §9 (OpenAI pricing page, verified 2026-11-21, Standard processing).
 * Prices are USD per 1M tokens, which equals micro-dollars (µ$) per token, so AiRequest.costUsdMicros is
 * `tokens × price`, rounded half-up once at the end.
 *
 * - Never guess a price: a model that is not in this table (or in the `ai.pricing` setting) cannot be
 *   configured (src/modules/ai/config.ts refuses to boot).
 * - Admins can override or add prices without a deploy through the AppSetting `ai.pricing`:
 *     { "gpt-image-2.6-sunburst": { "imageOutput": 32 }, "gpt-6.1-terra": { "output": 5.5 } }
 *   (partial objects are merged over the defaults; a new model needs a complete entry incl. `kind`).
 * - Check the pricing page whenever OPENAI_*_MODEL changes.
 */
import { z } from 'zod';

import { logger } from '../../lib/logger';
import { getSetting } from '../../lib/settings';

/** When the default table was last checked against the official pricing page. */
export const PRICING_VERIFIED_ON = '2026-11-21';

/** GPT Image models on the Images API (no cached-input discount on direct Images API requests). */
export interface ImageModelPrice {
  kind: 'image';
  textInput: number;
  imageInput: number;
  imageOutput: number;
  /** null = OpenAI lists no price (recorded at 0 and flagged in the log). */
  textOutput: number | null;
}

/** Responses API text/vision models. */
export interface TextModelPrice {
  kind: 'text';
  input: number;
  cachedInput: number;
  cacheWrite30m: number;
  cacheWrite12h: number;
  output: number;
  /** Long-context pricing (above `thresholdTokens` input tokens). */
  longContext?: { thresholdTokens: number; inputMultiplier: number; outputMultiplier: number } | null;
}

/** Free endpoints (moderation). */
export interface FreeModelPrice {
  kind: 'free';
}

export type ModelPrice = ImageModelPrice | TextModelPrice | FreeModelPrice;

const GPT_IMAGE_26: ImageModelPrice = { kind: 'image', textInput: 5, imageInput: 8, imageOutput: 30, textOutput: null };
const GPT_IMAGE_25: ImageModelPrice = { kind: 'image', textInput: 5, imageInput: 8, imageOutput: 30, textOutput: 0 };

/** Default price table (openai.md §9.1). */
export const DEFAULT_MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  'gpt-image-2.6-sunburst': GPT_IMAGE_26,
  'gpt-image-2.6-flare': GPT_IMAGE_26,
  'gpt-image-2.5-sunburst': GPT_IMAGE_25,
  'gpt-image-2.5-sunburst-2026-09-08': GPT_IMAGE_25,
  'gpt-image-2.5-flare': GPT_IMAGE_25,
  'gpt-image-2.5-flare-2026-09-08': GPT_IMAGE_25,
  'gpt-6.1-terra': {
    kind: 'text',
    input: 1,
    cachedInput: 0.05,
    cacheWrite30m: 1.25,
    cacheWrite12h: 2.5,
    output: 5,
    longContext: { thresholdTokens: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 },
  },
  'gpt-6.2-sol': { kind: 'text', input: 2, cachedInput: 0.1, cacheWrite30m: 2.5, cacheWrite12h: 5, output: 10, longContext: null },
  'omni-moderation-latest': { kind: 'free' },
};

/** True when `model` has a default price of the given kind. */
export function hasDefaultPrice(model: string, kind: ModelPrice['kind']): boolean {
  return Object.hasOwn(DEFAULT_MODEL_PRICES, model) && DEFAULT_MODEL_PRICES[model]?.kind === kind;
}

/** Models of a kind in the default table (for error messages). */
export function defaultModelsOfKind(kind: ModelPrice['kind']): string[] {
  return Object.entries(DEFAULT_MODEL_PRICES)
    .filter(([, price]) => price.kind === kind)
    .map(([model]) => model);
}

const rate = z.number().min(0).max(10_000);
const overrideSchema = z.record(
  z.string().min(1).max(100),
  z.object({
    kind: z.enum(['image', 'text', 'free']).optional(),
    textInput: rate.optional(),
    imageInput: rate.optional(),
    imageOutput: rate.optional(),
    textOutput: rate.nullable().optional(),
    input: rate.optional(),
    cachedInput: rate.optional(),
    cacheWrite30m: rate.optional(),
    cacheWrite12h: rate.optional(),
    output: rate.optional(),
  }),
);
type PriceOverrides = z.infer<typeof overrideSchema>;

/** Setting key of the admin price overrides. */
export const PRICING_SETTING_KEY = 'ai.pricing';

async function loadOverrides(): Promise<PriceOverrides> {
  const raw = await getSetting<Record<string, unknown>>(PRICING_SETTING_KEY, {});
  const parsed = overrideSchema.safeParse(raw);
  if (!parsed.success) {
    logger.warn({ issues: parsed.error.issues.slice(0, 5) }, 'Setting ai.pricing is invalid; using the default OpenAI price table');
    return {};
  }
  return parsed.data;
}

function merge(base: ModelPrice | undefined, override: PriceOverrides[string] | undefined): ModelPrice | null {
  if (!override) return base ?? null;
  const kind = override.kind ?? base?.kind;
  if (kind === 'free') return { kind: 'free' };
  if (kind === 'image') {
    const b = base?.kind === 'image' ? base : null;
    const textInput = override.textInput ?? b?.textInput;
    const imageInput = override.imageInput ?? b?.imageInput;
    const imageOutput = override.imageOutput ?? b?.imageOutput;
    if (textInput === undefined || imageInput === undefined || imageOutput === undefined) return base ?? null;
    return { kind: 'image', textInput, imageInput, imageOutput, textOutput: override.textOutput !== undefined ? override.textOutput : (b?.textOutput ?? null) };
  }
  if (kind === 'text') {
    const b = base?.kind === 'text' ? base : null;
    const input = override.input ?? b?.input;
    const output = override.output ?? b?.output;
    if (input === undefined || output === undefined) return base ?? null;
    return {
      kind: 'text',
      input,
      output,
      cachedInput: override.cachedInput ?? b?.cachedInput ?? input,
      cacheWrite30m: override.cacheWrite30m ?? b?.cacheWrite30m ?? input,
      cacheWrite12h: override.cacheWrite12h ?? b?.cacheWrite12h ?? input,
      longContext: b?.longContext ?? null,
    };
  }
  return base ?? null;
}

/** Effective price of a model (defaults merged with the `ai.pricing` setting), or null when unknown. */
export async function resolveModelPrice(model: string): Promise<ModelPrice | null> {
  const overrides = await loadOverrides();
  return merge(Object.hasOwn(DEFAULT_MODEL_PRICES, model) ? DEFAULT_MODEL_PRICES[model] : undefined, Object.hasOwn(overrides, model) ? overrides[model] : undefined);
}

// ---------------------------------------------------------------------------------------------------
// Usage → cost
// ---------------------------------------------------------------------------------------------------

/** Images API `usage` (GPT Image models). */
export interface ImageUsage {
  input_tokens?: number | null;
  input_tokens_details?: { image_tokens?: number | null; text_tokens?: number | null } | null;
  output_tokens?: number | null;
  output_tokens_details?: { image_tokens?: number | null; text_tokens?: number | null } | null;
}

/** Responses API `usage`. */
export interface TextUsage {
  input_tokens?: number | null;
  input_tokens_details?: {
    cached_tokens?: number | null;
    cache_write_tokens?: number | null;
    cache_write_tokens_details?: { ttl_30m_tokens?: number | null; ttl_12h_tokens?: number | null } | null;
  } | null;
  output_tokens?: number | null;
}

const n = (value: number | null | undefined): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

/** Cost of one Images API call (openai.md §9.5). Unknown input split is priced at the (higher) image rate. */
export function imageCostUsdMicros(price: ImageModelPrice, usage: ImageUsage | null | undefined): { micros: number; unpricedTextOutputTokens: number } {
  if (!usage) return { micros: 0, unpricedTextOutputTokens: 0 };
  const inputTotal = n(usage.input_tokens);
  const details = usage.input_tokens_details;
  const textIn = details ? n(details.text_tokens) : 0;
  const imageIn = details ? n(details.image_tokens) : inputTotal;
  const outDetails = usage.output_tokens_details;
  const imageOut = outDetails && outDetails.image_tokens !== undefined && outDetails.image_tokens !== null ? n(outDetails.image_tokens) : n(usage.output_tokens);
  const textOut = outDetails ? n(outDetails.text_tokens) : 0;
  const micros = textIn * price.textInput + imageIn * price.imageInput + imageOut * price.imageOutput + textOut * (price.textOutput ?? 0);
  return { micros: Math.round(micros), unpricedTextOutputTokens: price.textOutput === null ? textOut : 0 };
}

/** Cost of one Responses API call (openai.md §9.5), incl. prompt-cache reads/writes and long context. */
export function textCostUsdMicros(price: TextModelPrice, usage: TextUsage | null | undefined): number {
  if (!usage) return 0;
  const input = n(usage.input_tokens);
  const details = usage.input_tokens_details;
  const cached = n(details?.cached_tokens);
  const writes = n(details?.cache_write_tokens);
  const breakdown = details?.cache_write_tokens_details;
  // Without a TTL breakdown, writes are attributed to the 30-minute TTL (the request default we use).
  const write12h = breakdown ? n(breakdown.ttl_12h_tokens) : 0;
  const write30m = breakdown ? n(breakdown.ttl_30m_tokens) : writes;
  const ordinary = Math.max(0, input - cached - write30m - write12h);
  const long = price.longContext && input > price.longContext.thresholdTokens ? price.longContext : null;
  const inMult = long ? long.inputMultiplier : 1;
  const outMult = long ? long.outputMultiplier : 1;
  const micros =
    (ordinary * price.input + cached * price.cachedInput + write30m * price.cacheWrite30m + write12h * price.cacheWrite12h) * inMult +
    n(usage.output_tokens) * price.output * outMult;
  return Math.round(micros);
}
