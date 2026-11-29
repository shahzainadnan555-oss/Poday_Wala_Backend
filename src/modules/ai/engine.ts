/**
 * AI engines - OWNER: AI. One interface, two implementations:
 *   - the OpenAI engine (this file): real calls through ./openai-client.ts,
 *   - the dev simulator (./simulator.ts): NODE_ENV !== production AND AI_SIMULATOR_ENABLED.
 *
 * Every call writes exactly one AiRequest row (src/modules/ai/usage.ts), including failed attempts and
 * retries. Retry policy (openai.md §2.9): at most 2 attempts for 429 rate limits, 5xx and connection
 * errors (honouring Retry-After); billing 429s, moderation blocks and other 400s are never retried; a
 * timed-out image call is never retried (it may still be billed); an incomplete / malformed structured
 * output is retried once (with more output tokens).
 */
import { randomUUIDv7 } from 'node:crypto';

import { logger } from '../../lib/logger';
import type { AiOperation } from '../../lib/db';
import { getAiConfig, safetyIdentifier, type AiConfig } from './config';
import type { CandidateProduct, CandidateService } from './catalog';
import { decodeModelImage, InvalidModelImageError, prepareEditInput, standardSizeFor, type ImageSize } from './images';
import {
  AiCallError,
  buildAnalysisRequest,
  buildImageEditParams,
  buildModerationRequest,
  buildRecommendationRequest,
  callOptions,
  classifyOpenAiError,
  getOpenAiClient,
  readResponseOutput,
} from './openai-client';
import type { DesignDetails } from './schemas';
import { createSimulatorEngine } from './simulator';
import { GardenAnalysisSchema, MalformedOutputError, normalizeAnalysis, parseRecommendationOutput, type GardenAnalysis, type ParsedRecommendation, type RecommendationRefs } from './structured';
import { recordAiRequest, type RecordAiRequestInput } from './usage';
import { sleep } from './util';

/** Who/what a call belongs to (for AiRequest rows). */
export interface CallContext {
  userId: string;
  sessionId: string | null;
  generationId: string | null;
}

export interface ModerateInput extends CallContext {
  text?: string | null;
  imageJpeg?: Buffer | null;
}
export interface ModerateResult {
  flagged: boolean;
  categories: string[];
}

export interface AnalyzeInput extends CallContext {
  photoJpeg: Buffer;
  context: Record<string, unknown>;
  details: DesignDetails;
  cityName: string;
}

export interface RenderInput extends CallContext {
  kind: 'INITIAL' | 'VARIATION' | 'EDIT';
  prompt: string;
  /** Requested output size. */
  size: ImageSize;
  /** The image being edited (original photo, or the parent design for EDIT) - any size, prepared here. */
  primary: Buffer;
  /** Reference image (the original photo for EDIT). */
  reference?: Buffer | null;
  /** Shown on the simulator's watermark. */
  caption: string;
}
export interface RenderResult {
  buffer: Buffer;
  width: number;
  height: number;
  size: ImageSize;
}

export interface RecommendInput extends CallContext {
  designJpeg: Buffer;
  context: Record<string, unknown>;
  refs: RecommendationRefs;
  details: DesignDetails;
  plants: readonly CandidateProduct[];
  materials: readonly CandidateProduct[];
  services: readonly CandidateService[];
  styleLabel: string;
  spaceLabel: string;
}

/** The AI engine interface. */
export interface AiEngine {
  readonly name: 'openai' | 'simulator';
  readonly simulated: boolean;
  /** Model name stored on AiGeneration.model for image results. */
  readonly imageModel: string;
  moderate(input: ModerateInput): Promise<ModerateResult>;
  analyze(input: AnalyzeInput): Promise<GardenAnalysis>;
  render(input: RenderInput): Promise<RenderResult>;
  recommend(input: RecommendInput): Promise<ParsedRecommendation>;
}

/** The engine for the current configuration (callers check availability first). */
export function getAiEngine(config: AiConfig = getAiConfig()): AiEngine {
  if (config.mode === 'simulator') return createSimulatorEngine(config);
  return createOpenAiEngine(config);
}

// ---------------------------------------------------------------------------------------------------
// OpenAI engine
// ---------------------------------------------------------------------------------------------------

interface InvokeSpec<R, V> {
  ctx: CallContext;
  operation: AiOperation;
  endpoint: string;
  model: string;
  kind: 'image' | 'text' | 'moderation';
  maxAttempts: number;
  imageCount: number;
  send: (clientRequestId: string, attempt: number) => Promise<R>;
  usage: (raw: R) => RecordAiRequestInput['usage'];
  requestIdOf: (raw: R) => string | null;
  /** Validates the raw response; throws AiCallError for unusable output (recorded as FAILED, cost kept). */
  inspect: (raw: R) => Promise<V> | V;
}

function backoffMs(config: AiConfig, attempt: number, retryAfter: number | null): number {
  if (retryAfter !== null) return Math.min(retryAfter, 30_000);
  const base = config.retryBaseDelayMs * 2 ** (attempt - 1);
  return Math.min(base + Math.floor(Math.random() * base * 0.25), 30_000);
}

async function invoke<R, V>(config: AiConfig, spec: InvokeSpec<R, V>): Promise<V> {
  let lastError: AiCallError | null = null;
  for (let attempt = 1; attempt <= spec.maxAttempts; attempt += 1) {
    const id = randomUUIDv7();
    const started = performance.now();
    const base = {
      id,
      userId: spec.ctx.userId,
      sessionId: spec.ctx.sessionId,
      generationId: spec.ctx.generationId,
      operation: spec.operation,
      model: spec.model,
      endpoint: spec.endpoint,
      imageCount: spec.imageCount,
    };
    let raw: R;
    try {
      raw = await spec.send(id, attempt);
    } catch (error) {
      const classified = classifyOpenAiError(error, spec.kind);
      await recordAiRequest({
        ...base,
        status: 'FAILED',
        latencyMs: performance.now() - started,
        providerRequestId: classified.providerRequestId,
        errorCode: classified.code,
        errorMessage: classified.message,
      });
      logger.warn({ operation: spec.operation, model: spec.model, code: classified.code, status: classified.status, providerRequestId: classified.providerRequestId, attempt }, 'OpenAI call failed');
      lastError = classified;
      if (!classified.retryable || attempt >= spec.maxAttempts) throw classified;
      await sleep(backoffMs(config, attempt, classified.retryAfterMs));
      continue;
    }
    const latencyMs = performance.now() - started;
    const providerRequestId = spec.requestIdOf(raw);
    try {
      const value = await spec.inspect(raw);
      await recordAiRequest({ ...base, status: 'SUCCEEDED', usage: spec.usage(raw), latencyMs, providerRequestId });
      return value;
    } catch (error) {
      const classified =
        error instanceof AiCallError
          ? error
          : error instanceof MalformedOutputError
            ? new AiCallError('MALFORMED_OUTPUT', error.message, { retryable: true })
            : error instanceof InvalidModelImageError
              ? new AiCallError('INVALID_IMAGE', error.message, { retryable: false })
              : classifyOpenAiError(error, spec.kind);
      await recordAiRequest({ ...base, status: 'FAILED', usage: spec.usage(raw), latencyMs, providerRequestId, errorCode: classified.code, errorMessage: classified.message });
      logger.warn({ operation: spec.operation, model: spec.model, code: classified.code, providerRequestId, attempt }, 'OpenAI returned unusable output');
      lastError = classified;
      if (!classified.retryable || attempt >= spec.maxAttempts) throw classified;
    }
  }
  throw lastError ?? new AiCallError('PROVIDER_ERROR', 'The AI call failed.');
}

/** Parses a structured-output response into JSON (refusal / incomplete / invalid JSON → AiCallError). */
function structuredJson(response: Parameters<typeof readResponseOutput>[0]): unknown {
  const out = readResponseOutput(response);
  if (out.refusal) throw new AiCallError('REFUSED', 'The AI declined to analyse this request.', { retryable: false });
  if (out.status === 'incomplete') throw new AiCallError('INCOMPLETE', `The AI answer was incomplete (${out.incompleteReason ?? 'unknown'}).`, { retryable: true });
  if (!out.text) throw new AiCallError('MALFORMED_OUTPUT', 'The AI returned no answer.', { retryable: true });
  try {
    return JSON.parse(out.text) as unknown;
  } catch {
    throw new AiCallError('MALFORMED_OUTPUT', 'The AI answer was not valid JSON.', { retryable: true });
  }
}

/** Creates the real OpenAI engine. */
export function createOpenAiEngine(config: AiConfig): AiEngine {
  return {
    name: 'openai',
    simulated: false,
    imageModel: config.imageModel,

    async moderate(input) {
      if (!input.text && !input.imageJpeg) return { flagged: false, categories: [] };
      const client = getOpenAiClient(config);
      const body = buildModerationRequest(config, { text: input.text ?? null, imageJpeg: input.imageJpeg ?? null });
      return invoke(config, {
        ctx: input,
        operation: 'MODERATION',
        endpoint: '/v1/moderations',
        model: config.moderationModel,
        kind: 'moderation',
        maxAttempts: 2,
        imageCount: input.imageJpeg ? 1 : 0,
        send: (id) => Promise.resolve(client.moderations.create(body, callOptions(config.textTimeoutMs, id))),
        usage: () => null,
        requestIdOf: (raw) => raw._request_id ?? null,
        inspect: (raw) => {
          const result = raw.results?.[0];
          if (!result) throw new AiCallError('MALFORMED_OUTPUT', 'The moderation answer was empty.', { retryable: true });
          const categories = Object.entries(result.categories ?? {})
            .filter(([, value]) => value === true)
            .map(([key]) => key);
          return { flagged: Boolean(result.flagged), categories };
        },
      });
    },

    async analyze(input) {
      const client = getOpenAiClient(config);
      const safetyId = safetyIdentifier(input.userId, config);
      return invoke(config, {
        ctx: input,
        operation: 'VISION_ANALYSIS',
        endpoint: '/v1/responses',
        model: config.visionModel,
        kind: 'text',
        maxAttempts: 2,
        imageCount: 1,
        send: (id, attempt) =>
          Promise.resolve(
            client.responses.create(
              buildAnalysisRequest(config, { photoJpeg: input.photoJpeg, context: input.context, safetyId, maxOutputTokens: attempt > 1 ? 12_000 : 8_000 }),
              callOptions(config.textTimeoutMs, id),
            ),
          ),
        usage: (raw) => ({ kind: 'text', value: raw.usage ?? null }),
        requestIdOf: (raw) => raw._request_id ?? null,
        inspect: (raw) => {
          const json = structuredJson(raw);
          const parsed = GardenAnalysisSchema.safeParse(json);
          if (!parsed.success) throw new AiCallError('MALFORMED_OUTPUT', `The photo analysis did not match the schema: ${parsed.error.issues[0]?.message ?? 'invalid'}`, { retryable: true });
          return normalizeAnalysis(parsed.data);
        },
      });
    },

    async render(input) {
      const client = getOpenAiClient(config);
      const safetyId = safetyIdentifier(input.userId, config);
      const attemptRender = async (size: ImageSize): Promise<RenderResult> => {
        const images = [{ buffer: await prepareEditInput(input.primary, size), filename: input.kind === 'EDIT' ? 'design.jpg' : 'photo.jpg' }];
        if (input.reference) images.push({ buffer: await prepareEditInput(input.reference, size), filename: 'original-photo.jpg' });
        const params = await buildImageEditParams(config, { images, prompt: input.prompt, size, kind: input.kind, safetyId });
        return invoke(config, {
          ctx: input,
          operation: 'IMAGE_EDIT',
          endpoint: '/v1/images/edits',
          model: config.imageModel,
          kind: 'image',
          maxAttempts: 2,
          imageCount: 1,
          send: (id) => Promise.resolve(client.images.edit(params, callOptions(config.imageTimeoutMs, id))),
          usage: (raw) => ({ kind: 'image', value: raw.usage ?? null }),
          requestIdOf: (raw) => raw._request_id ?? null,
          inspect: async (raw) => {
            const decoded = await decodeModelImage(raw.data?.[0]?.b64_json);
            if (decoded.width !== size.width || decoded.height !== size.height) {
              logger.warn({ requested: size, received: { width: decoded.width, height: decoded.height } }, 'OpenAI image size differs from the requested size');
            }
            return { buffer: decoded.buffer, width: decoded.width, height: decoded.height, size };
          },
        });
      };
      try {
        return await attemptRender(input.size);
      } catch (error) {
        // Custom sizes on GPT-Image-2.6 are UNVERIFIED (openai.md §2.3.3): fall back once to a standard size.
        const standard = standardSizeFor(input.size.width / input.size.height);
        const sizeRejected = error instanceof AiCallError && error.code === 'PROVIDER_REJECTED' && (error.param === 'size' || /size/i.test(error.message));
        if (sizeRejected && (standard.width !== input.size.width || standard.height !== input.size.height)) {
          logger.warn({ requested: input.size, fallback: standard }, 'Image size rejected - retrying with a standard size');
          return attemptRender(standard);
        }
        throw error;
      }
    },

    async recommend(input) {
      const client = getOpenAiClient(config);
      const safetyId = safetyIdentifier(input.userId, config);
      return invoke(config, {
        ctx: input,
        operation: 'RECOMMENDATION',
        endpoint: '/v1/responses',
        model: config.visionModel,
        kind: 'text',
        maxAttempts: 2,
        imageCount: 1,
        send: (id, attempt) =>
          Promise.resolve(
            client.responses.create(
              buildRecommendationRequest(config, { designJpeg: input.designJpeg, context: input.context, refs: input.refs, safetyId, maxOutputTokens: attempt > 1 ? 18_000 : 12_000 }),
              callOptions(config.textTimeoutMs, id),
            ),
          ),
        usage: (raw) => ({ kind: 'text', value: raw.usage ?? null }),
        requestIdOf: (raw) => raw._request_id ?? null,
        inspect: (raw) => parseRecommendationOutput(structuredJson(raw), input.refs),
      });
    },
  };
}
