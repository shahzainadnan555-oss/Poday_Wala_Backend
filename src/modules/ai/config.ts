/**
 * AI Garden Designer configuration - OWNER: AI. Parses the OpenAI variables of docs/integrations/openai.md §8
 * (defaults from that document; model names are never invented) and decides the mode:
 *
 *   - "simulator": NODE_ENV !== production AND AI_SIMULATOR_ENABLED=true (dev "TEST MODE", no OpenAI calls).
 *                  The simulator wins over a configured key so development never spends money by accident.
 *   - "openai":    OPENAI_API_KEY is set (real calls).
 *   - "disabled":  neither → AI endpoints answer 503 PROVIDER_NOT_CONFIGURED with a friendly message.
 *
 * The configuration is validated when this module is imported (i.e. at boot): an unknown/retired model, an
 * invalid size or timeout, or a production-only problem (OPENAI_LOG=debug, missing/weak safety-id secret,
 * non-https base URL) throws {@link AiConfigError} so the server refuses to start. The API key never leaves
 * the backend and is never logged.
 */
import { z } from 'zod';

import { env, isWeakSecret, readEnvSource } from '../../config/env';
import { hmac } from '../../lib/crypto';
import { providerNotConfigured } from '../../lib/errors';
import { defaultModelsOfKind, hasDefaultPrice } from './pricing';

/** How the designer runs. */
export type AiRunMode = 'openai' | 'simulator' | 'disabled';
/** What the app shows (GET /api/v1/ai/config). */
export type AiServiceMode = 'LIVE' | 'TEST_MODE' | 'UNAVAILABLE';

/** `OPENAI_IMAGE_SIZE`: aspect-matched sizes (openai.md §2.3.3), only the 3 standard sizes, or one fixed size. */
export type ImageSizeSetting = { mode: 'match' } | { mode: 'standard' } | { mode: 'fixed'; width: number; height: number };

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ImageQuality = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ImageOutputFormat = 'jpeg' | 'webp' | 'png';

/** Effective AI configuration. */
export interface AiConfig {
  mode: AiRunMode;
  apiKey: string | null;
  organization: string | null;
  project: string | null;
  baseURL: string | null;
  visionModel: string;
  visionReasoningEffort: ReasoningEffort;
  imageModel: string;
  imageQuality: ImageQuality;
  imageSize: ImageSizeSetting;
  imageOutputFormat: ImageOutputFormat;
  imageOutputCompression: number;
  imageTimeoutMs: number;
  textTimeoutMs: number;
  /** Free moderation model (openai.md §2.8). */
  moderationModel: string;
  /** In-process worker concurrency (OPENAI_MAX_CONCURRENT_IMAGE_JOBS). */
  maxConcurrentJobs: number;
  /** HMAC key for `safety_identifier` (openai.md §3.3). */
  safetyIdSecret: string;
  /** Artificial delay of each simulated step (dev only) so the app shows its progress states. */
  simulatorDelayMs: number;
  /** Base delay of the job-level retry backoff (429 / 5xx / connection errors). */
  retryBaseDelayMs: number;
}

/** Thrown at boot when the AI configuration is invalid. */
export class AiConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Invalid AI (OpenAI) configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'AiConfigError';
    this.problems = problems;
  }
}

/** Retired / shutting-down image models (openai.md §1.2) - refused with a clear message. */
const RETIRED_IMAGE_MODELS = new Set(['gpt-image-1', 'gpt-image-1-mini', 'gpt-image-1.5', 'gpt-image-1.5-2025-12-16', 'chatgpt-image-latest', 'dall-e-2', 'dall-e-3', 'gpt-image-2', 'gpt-image-2-2026-04-21']);

/** Capabilities of the image models we allow (openai.md §1.3, §2.3.1). `input_fidelity` exists only on gpt-image-1.5, which we do not allow. */
export function imageModelCapabilities(model: string): { complexity: boolean; inputFidelity: boolean; customSizes: boolean } {
  return {
    complexity: model.startsWith('gpt-image-2.6-'),
    inputFidelity: false,
    customSizes: model.startsWith('gpt-image-2.5-') || model.startsWith('gpt-image-2.6-'),
  };
}

const timeoutMs = z.coerce.number().int().min(5_000).max(600_000);

const AiEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  AI_SIMULATOR_ENABLED: z.stringbool().default(false),
  AI_SIMULATOR_DELAY_MS: z.coerce.number().int().min(0).max(60_000).default(1500),
  OPENAI_API_KEY: z.string().min(20, 'OPENAI_API_KEY looks too short').optional(),
  OPENAI_ORG_ID: z.string().max(200).optional(),
  OPENAI_PROJECT_ID: z.string().max(200).optional(),
  OPENAI_BASE_URL: z.url().optional(),
  OPENAI_VISION_MODEL: z.string().max(100).default('gpt-6.1-terra'),
  OPENAI_VISION_REASONING_EFFORT: z.enum(['none', 'low', 'medium', 'high', 'xhigh', 'max']).default('medium'),
  OPENAI_IMAGE_MODEL: z.string().max(100).default('gpt-image-2.6-sunburst'),
  OPENAI_IMAGE_QUALITY: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('high'),
  OPENAI_IMAGE_SIZE: z.string().trim().toLowerCase().default('match'),
  OPENAI_IMAGE_OUTPUT_FORMAT: z.enum(['jpeg', 'webp', 'png']).default('jpeg'),
  OPENAI_IMAGE_OUTPUT_COMPRESSION: z.coerce.number().int().min(0).max(100).default(90),
  OPENAI_TIMEOUT_MS: timeoutMs.optional(),
  OPENAI_IMAGE_TIMEOUT_MS: timeoutMs.optional(),
  OPENAI_TEXT_TIMEOUT_MS: timeoutMs.optional(),
  OPENAI_MAX_CONCURRENT_IMAGE_JOBS: z.coerce.number().int().min(1).max(20).default(3),
  OPENAI_SAFETY_ID_SECRET: z.string().min(16, 'OPENAI_SAFETY_ID_SECRET must be at least 16 characters').optional(),
  OPENAI_LOG: z.string().trim().toLowerCase().optional(),
});

/** Validates a custom `WIDTHxHEIGHT` against the Images API rules (openai.md §2.3.1). */
export function customSizeProblem(width: number, height: number): string | null {
  if (width % 16 !== 0 || height % 16 !== 0) return 'both edges must be multiples of 16';
  const ratio = width / height;
  if (ratio > 3 || ratio < 1 / 3) return 'the aspect ratio must be between 1:3 and 3:1';
  if (Math.max(width, height) > 3840) return 'the longest edge must be at most 3840 px';
  const pixels = width * height;
  if (pixels < 655_360 || pixels > 8_294_400) return 'the total pixels must be between 655,360 and 8,294,400';
  return null;
}

function parseImageSize(value: string, problems: string[]): ImageSizeSetting {
  if (value === 'match' || value === 'auto-match') return { mode: 'match' };
  if (value === 'standard') return { mode: 'standard' };
  const match = /^(\d{3,4})x(\d{3,4})$/.exec(value);
  if (!match) {
    problems.push('OPENAI_IMAGE_SIZE must be "match", "standard" or WIDTHxHEIGHT (never "auto": cost becomes unpredictable)');
    return { mode: 'match' };
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  const problem = customSizeProblem(width, height);
  if (problem) problems.push(`OPENAI_IMAGE_SIZE ${value}: ${problem}`);
  return { mode: 'fixed', width, height };
}

/** Dev-only fallback for the safety-identifier HMAC key (production requires OPENAI_SAFETY_ID_SECRET). */
const DEV_SAFETY_ID_SECRET = 'dev-insecure-openai-safety-identifier-secret';

/**
 * Parses an env source into the AI configuration. Pure (tests call it with crafted inputs).
 * Throws {@link AiConfigError} listing every problem.
 */
export function parseAiConfig(input: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): AiConfig {
  const source = readEnvSource(input as NodeJS.ProcessEnv);
  const parsed = AiEnvSchema.safeParse(source);
  if (!parsed.success) {
    throw new AiConfigError(parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`));
  }
  const e = parsed.data;
  const problems: string[] = [];
  const isProduction = e.NODE_ENV === 'production';

  if (RETIRED_IMAGE_MODELS.has(e.OPENAI_IMAGE_MODEL)) {
    problems.push(`OPENAI_IMAGE_MODEL ${e.OPENAI_IMAGE_MODEL} is retired or shutting down (see docs/integrations/openai.md §1.2)`);
  } else if (!hasDefaultPrice(e.OPENAI_IMAGE_MODEL, 'image')) {
    problems.push(`OPENAI_IMAGE_MODEL ${e.OPENAI_IMAGE_MODEL} has no entry in the price table (supported: ${defaultModelsOfKind('image').join(', ')})`);
  }
  if (!hasDefaultPrice(e.OPENAI_VISION_MODEL, 'text')) {
    problems.push(`OPENAI_VISION_MODEL ${e.OPENAI_VISION_MODEL} has no entry in the price table (supported: ${defaultModelsOfKind('text').join(', ')})`);
  }
  if (e.OPENAI_VISION_REASONING_EFFORT === 'none' && e.OPENAI_VISION_MODEL.startsWith('gpt-6.2-')) {
    problems.push('OPENAI_VISION_REASONING_EFFORT "none" is not allowed on GPT-6.2 models');
  }
  const imageSize = parseImageSize(e.OPENAI_IMAGE_SIZE, problems);

  if (isProduction) {
    if (e.OPENAI_LOG === 'debug') problems.push('OPENAI_LOG must not be "debug" in production (it can log sensitive data)');
    if (e.OPENAI_BASE_URL && !e.OPENAI_BASE_URL.startsWith('https://')) problems.push('OPENAI_BASE_URL must use https:// in production');
    if (e.OPENAI_API_KEY) {
      if (!e.OPENAI_SAFETY_ID_SECRET) problems.push('OPENAI_SAFETY_ID_SECRET is required in production when OPENAI_API_KEY is set');
      else if (isWeakSecret(e.OPENAI_SAFETY_ID_SECRET)) problems.push('OPENAI_SAFETY_ID_SECRET is too weak (use 32+ random characters, e.g. openssl rand -base64 48)');
    }
  }
  if (problems.length > 0) throw new AiConfigError(problems);

  const simulator = !isProduction && e.AI_SIMULATOR_ENABLED;
  const mode: AiRunMode = simulator ? 'simulator' : e.OPENAI_API_KEY ? 'openai' : 'disabled';
  return {
    mode,
    apiKey: e.OPENAI_API_KEY ?? null,
    organization: e.OPENAI_ORG_ID ?? null,
    project: e.OPENAI_PROJECT_ID ?? null,
    baseURL: e.OPENAI_BASE_URL ?? null,
    visionModel: e.OPENAI_VISION_MODEL,
    visionReasoningEffort: e.OPENAI_VISION_REASONING_EFFORT,
    imageModel: e.OPENAI_IMAGE_MODEL,
    imageQuality: e.OPENAI_IMAGE_QUALITY,
    imageSize,
    imageOutputFormat: e.OPENAI_IMAGE_OUTPUT_FORMAT,
    imageOutputCompression: e.OPENAI_IMAGE_OUTPUT_COMPRESSION,
    imageTimeoutMs: e.OPENAI_IMAGE_TIMEOUT_MS ?? e.OPENAI_TIMEOUT_MS ?? 240_000,
    textTimeoutMs: e.OPENAI_TEXT_TIMEOUT_MS ?? e.OPENAI_TIMEOUT_MS ?? 120_000,
    moderationModel: 'omni-moderation-latest',
    maxConcurrentJobs: e.OPENAI_MAX_CONCURRENT_IMAGE_JOBS,
    safetyIdSecret: e.OPENAI_SAFETY_ID_SECRET ?? DEV_SAFETY_ID_SECRET,
    simulatorDelayMs: e.AI_SIMULATOR_DELAY_MS,
    retryBaseDelayMs: 1000,
  };
}

// Validated once at import (boot). NODE_ENV comes from the core env so tests and the shell agree.
let current: AiConfig = parseAiConfig({ ...process.env, NODE_ENV: env.NODE_ENV });
const bootConfig = current;

/** The effective AI configuration. */
export function getAiConfig(): AiConfig {
  return current;
}

/** Tests only: overrides parts of the configuration (null restores the boot configuration). */
export function setAiConfigForTests(overrides: Partial<AiConfig> | null): AiConfig {
  current = overrides ? { ...bootConfig, ...overrides } : bootConfig;
  return current;
}

/** What the app shows. */
export function aiServiceMode(config: AiConfig = getAiConfig()): AiServiceMode {
  if (config.mode === 'openai') return 'LIVE';
  if (config.mode === 'simulator') return 'TEST_MODE';
  return 'UNAVAILABLE';
}

/** User-safe message when the designer cannot run. */
export const AI_UNAVAILABLE_MESSAGE = 'The AI Garden Designer is not available right now. Please try again later.';

/** Throws 503 PROVIDER_NOT_CONFIGURED when neither OpenAI nor the dev simulator is configured. */
export function assertAiAvailable(config: AiConfig = getAiConfig()): void {
  if (config.mode === 'disabled') throw providerNotConfigured(AI_UNAVAILABLE_MESSAGE, { provider: 'openai' });
}

/** `safety_identifier` = "pw_" + HMAC-SHA256(secret, userId) hex (openai.md §3.3): stable, no personal data. */
export function safetyIdentifier(userId: string, config: AiConfig = getAiConfig()): string {
  return `pw_${hmac(config.safetyIdSecret, userId)}`;
}
