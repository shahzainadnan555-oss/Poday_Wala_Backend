/**
 * OpenAI SDK wrapper - OWNER: AI (docs/integrations/openai.md §2, §11). The API key never leaves the backend.
 *
 * - One lazily created `OpenAI` client with `maxRetries: 0` (our own job-level retry policy, §2.9) and an
 *   explicit per-call timeout; every call sends `X-Client-Request-Id` = the AiRequest id (UUIDv7).
 * - Request builders produce the exact shapes of §11 (Images API edits, Responses API with strict
 *   Structured Outputs and `store: false`, free moderation). Tests assert them through a fake client
 *   installed with {@link setOpenAiClientForTests}.
 * - {@link classifyOpenAiError} maps SDK errors to our failure codes and retry decisions (§2.9).
 */
import OpenAI, { toFile } from 'openai';
import type { ImageEditParamsNonStreaming, ImagesResponse } from 'openai/resources/images';
import type { ModerationCreateParams, ModerationCreateResponse } from 'openai/resources/moderations';
import type { Response as OpenAiResponse, ResponseCreateParamsNonStreaming } from 'openai/resources/responses/responses';

import { imageModelCapabilities, type AiConfig } from './config';
import type { ImageSize } from './images';
import { jpegDataUrl, sizeString } from './images';
import { ANALYSIS_INSTRUCTIONS, RECOMMENDATION_INSTRUCTIONS } from './prompts';
import { analysisTextFormat, recommendationTextFormat, type RecommendationRefs } from './structured';

/** Per-call options we pass to the SDK. */
export interface CallOptions {
  timeout: number;
  maxRetries: number;
  headers: Record<string, string>;
}

type WithRequestId<T> = T & { _request_id?: string | null };

/** The subset of the SDK client the AI module uses (the real `OpenAI` client satisfies it). */
export interface OpenAiClientLike {
  images: { edit(body: ImageEditParamsNonStreaming, options?: CallOptions): PromiseLike<WithRequestId<ImagesResponse>> };
  responses: { create(body: ResponseCreateParamsNonStreaming, options?: CallOptions): PromiseLike<WithRequestId<OpenAiResponse>> };
  moderations: { create(body: ModerationCreateParams, options?: CallOptions): PromiseLike<WithRequestId<ModerationCreateResponse>> };
}

let realClient: { key: string; client: OpenAI } | null = null;
let testClient: OpenAiClientLike | null = null;

/** The SDK client for the current configuration (requires OPENAI_API_KEY). */
export function getOpenAiClient(config: AiConfig): OpenAiClientLike {
  if (testClient) return testClient;
  if (!config.apiKey) throw new AiCallError('PROVIDER_NOT_CONFIGURED', 'OPENAI_API_KEY is not set', { retryable: false });
  const cacheKey = `${config.apiKey}|${config.organization ?? ''}|${config.project ?? ''}|${config.baseURL ?? ''}`;
  if (!realClient || realClient.key !== cacheKey) {
    realClient = {
      key: cacheKey,
      client: new OpenAI({
        apiKey: config.apiKey,
        organization: config.organization,
        project: config.project,
        ...(config.baseURL ? { baseURL: config.baseURL } : {}),
        maxRetries: 0,
        timeout: config.textTimeoutMs,
      }),
    };
  }
  return realClient.client;
}

/** Tests only: installs a fake client (null restores the real one). */
export function setOpenAiClientForTests(client: OpenAiClientLike | null): void {
  testClient = client;
}

// ---------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------

/** Our failure codes (stored as AiRequest.errorCode / AiGeneration.errorCode). */
export type AiFailureCode =
  | 'CONTENT_BLOCKED'
  | 'PROVIDER_REJECTED'
  | 'PROVIDER_NOT_CONFIGURED'
  | 'PROVIDER_QUOTA'
  | 'PROVIDER_BUSY'
  | 'PROVIDER_ERROR'
  | 'TIMEOUT'
  | 'MALFORMED_OUTPUT'
  | 'REFUSED'
  | 'INCOMPLETE'
  | 'INVALID_IMAGE'
  | 'BUDGET_EXHAUSTED';

/** A classified failure of one OpenAI call. */
export class AiCallError extends Error {
  readonly code: AiFailureCode;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;
  readonly providerRequestId: string | null;
  readonly status: number | null;
  readonly param: string | null;
  constructor(code: AiFailureCode, message: string, options: { retryable?: boolean; retryAfterMs?: number | null; providerRequestId?: string | null; status?: number | null; param?: string | null } = {}) {
    super(message);
    this.name = 'AiCallError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.providerRequestId = options.providerRequestId ?? null;
    this.status = options.status ?? null;
    this.param = options.param ?? null;
  }
}

const BILLING_CODES = new Set(['credit_balance_exhausted', 'organization_spend_limit_exceeded', 'project_spend_limit_exceeded', 'organization_usage_limit_exceeded', 'insufficient_quota', 'billing_hard_limit_reached']);

function retryAfterMs(headers: Headers | undefined): number | null {
  if (!headers || typeof headers.get !== 'function') return null;
  const ms = Number(headers.get('retry-after-ms'));
  if (Number.isFinite(ms) && ms > 0) return Math.min(ms, 60_000);
  const seconds = Number(headers.get('retry-after'));
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 60_000);
  return null;
}

/** Maps an SDK (or other) error to an {@link AiCallError} (openai.md §2.9). */
export function classifyOpenAiError(error: unknown, kind: 'image' | 'text' | 'moderation'): AiCallError {
  if (error instanceof AiCallError) return error;
  if (error instanceof OpenAI.APIConnectionTimeoutError) {
    // A timed-out image call may still be billed (UNVERIFIED) - never retried; text calls are retried once.
    return new AiCallError('TIMEOUT', 'The AI service did not answer in time.', { retryable: kind !== 'image' });
  }
  if (error instanceof OpenAI.APIUserAbortError) return new AiCallError('TIMEOUT', 'The AI request was cancelled.', { retryable: false });
  if (error instanceof OpenAI.APIConnectionError) return new AiCallError('PROVIDER_ERROR', 'Could not reach the AI service.', { retryable: true });
  if (error instanceof OpenAI.APIError) {
    const status = typeof error.status === 'number' ? error.status : null;
    const code = error.code ?? null;
    const base = { providerRequestId: error.requestID ?? null, status, param: error.param ?? null };
    if (status === 400) {
      if (code === 'moderation_blocked' || error.type === 'image_generation_user_error') {
        return new AiCallError('CONTENT_BLOCKED', 'The AI service declined this photo or request.', { ...base, retryable: false });
      }
      return new AiCallError('PROVIDER_REJECTED', `The AI service rejected the request (${code ?? 'bad_request'}).`, { ...base, retryable: false });
    }
    if (status === 401 || status === 403 || status === 404) {
      return new AiCallError('PROVIDER_NOT_CONFIGURED', `The AI service is not set up correctly (${status}).`, { ...base, retryable: false });
    }
    if (status === 429) {
      if ((code && BILLING_CODES.has(code)) || error.type === 'insufficient_quota') {
        return new AiCallError('PROVIDER_QUOTA', 'The AI service account has no credit or reached its spend limit.', { ...base, retryable: false });
      }
      return new AiCallError('PROVIDER_BUSY', 'The AI service is busy.', { ...base, retryable: true, retryAfterMs: retryAfterMs(error.headers as Headers | undefined) });
    }
    if (status !== null && status >= 500) {
      return new AiCallError('PROVIDER_ERROR', 'The AI service had a temporary problem.', { ...base, retryable: true, retryAfterMs: retryAfterMs(error.headers as Headers | undefined) });
    }
    return new AiCallError('PROVIDER_ERROR', `Unexpected AI service response (${status ?? 'unknown'}).`, { ...base, retryable: false });
  }
  return new AiCallError('PROVIDER_ERROR', error instanceof Error ? error.message : 'Unknown AI error', { retryable: false });
}

// ---------------------------------------------------------------------------------------------------
// Request builders (openai.md §11)
// ---------------------------------------------------------------------------------------------------

/** Per-call SDK options: explicit timeout, no SDK retries, our client request id. */
export function callOptions(timeout: number, clientRequestId: string): CallOptions {
  return { timeout, maxRetries: 0, headers: { 'X-Client-Request-Id': clientRequestId } };
}

/** Responses API request of the vision analysis (strict `garden_analysis` schema, `store: false`). */
export function buildAnalysisRequest(config: AiConfig, input: { photoJpeg: Buffer; context: Record<string, unknown>; safetyId: string; maxOutputTokens?: number }): ResponseCreateParamsNonStreaming {
  return {
    model: config.visionModel,
    input: [
      { role: 'developer', content: [{ type: 'input_text', text: ANALYSIS_INSTRUCTIONS, prompt_cache_breakpoint: { mode: 'explicit' } }] },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: JSON.stringify(input.context) },
          { type: 'input_image', image_url: jpegDataUrl(input.photoJpeg), detail: 'high' },
        ],
      },
    ],
    text: { format: analysisTextFormat() },
    reasoning: { effort: config.visionReasoningEffort },
    max_output_tokens: input.maxOutputTokens ?? 8000,
    store: false,
    safety_identifier: input.safetyId,
    prompt_cache_options: { mode: 'explicit' },
  };
}

/** Responses API request of the recommendation step (strict schema with candidate-ref enums). */
export function buildRecommendationRequest(
  config: AiConfig,
  input: { designJpeg: Buffer; context: Record<string, unknown>; refs: RecommendationRefs; safetyId: string; maxOutputTokens?: number },
): ResponseCreateParamsNonStreaming {
  return {
    model: config.visionModel,
    input: [
      { role: 'developer', content: [{ type: 'input_text', text: RECOMMENDATION_INSTRUCTIONS, prompt_cache_breakpoint: { mode: 'explicit' } }] },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: JSON.stringify(input.context) },
          { type: 'input_image', image_url: jpegDataUrl(input.designJpeg), detail: 'low' },
        ],
      },
    ],
    text: { format: recommendationTextFormat(input.refs) },
    reasoning: { effort: config.visionReasoningEffort },
    max_output_tokens: input.maxOutputTokens ?? 12000,
    store: false,
    safety_identifier: input.safetyId,
    prompt_cache_options: { mode: 'explicit' },
  };
}

/** Images API edit params. `images[0]` is edited; further images are references (the prompt names their role). */
export async function buildImageEditParams(
  config: AiConfig,
  input: { images: ReadonlyArray<{ buffer: Buffer; filename: string }>; prompt: string; size: ImageSize; kind: 'INITIAL' | 'VARIATION' | 'EDIT'; safetyId: string },
): Promise<ImageEditParamsNonStreaming> {
  const files = await Promise.all(input.images.map((image) => toFile(image.buffer, image.filename, { type: 'image/jpeg' })));
  const first = files[0];
  if (!first) throw new Error('An image edit needs at least one input image');
  const capabilities = imageModelCapabilities(config.imageModel);
  const compressible = config.imageOutputFormat === 'jpeg' || config.imageOutputFormat === 'webp';
  return {
    model: config.imageModel,
    image: files.length === 1 ? first : files,
    prompt: input.prompt,
    size: sizeString(input.size),
    quality: config.imageQuality,
    output_format: config.imageOutputFormat,
    ...(compressible ? { output_compression: config.imageOutputCompression } : {}),
    n: 1,
    safety_identifier: input.safetyId,
    // Follow-up edits are focused changes (openai.md §0); 2.6 models only.
    ...(input.kind === 'EDIT' && capabilities.complexity ? { complexity: 'medium' as const } : {}),
    // GPT Image 2.x has no fidelity knob ("Omit input_fidelity on image edits", §1.3).
    ...(capabilities.inputFidelity ? { input_fidelity: 'high' as const } : {}),
  };
}

/** Moderation request (free): optional text and optional image. */
export function buildModerationRequest(config: AiConfig, input: { text?: string | null; imageJpeg?: Buffer | null }): ModerationCreateParams {
  const parts: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [];
  if (input.text) parts.push({ type: 'text', text: input.text });
  if (input.imageJpeg) parts.push({ type: 'image_url', image_url: { url: jpegDataUrl(input.imageJpeg) } });
  return { model: config.moderationModel, input: parts };
}

// ---------------------------------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------------------------------

/** Text, refusal and completion state of a Responses API result. */
export function readResponseOutput(response: OpenAiResponse): { text: string | null; refusal: string | null; status: string | null; incompleteReason: string | null } {
  let text = '';
  let refusal: string | null = null;
  for (const item of response.output ?? []) {
    if (item.type !== 'message') continue;
    for (const part of item.content ?? []) {
      if (part.type === 'output_text') text += part.text;
      else if (part.type === 'refusal') refusal = part.refusal;
    }
  }
  if (!text && typeof (response as { output_text?: unknown }).output_text === 'string') text = (response as { output_text: string }).output_text;
  return {
    text: text || null,
    refusal,
    status: response.status ?? null,
    incompleteReason: response.incomplete_details?.reason ?? null,
  };
}
