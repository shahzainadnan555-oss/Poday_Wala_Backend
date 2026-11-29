/**
 * Easypaisa configuration (docs/integrations/easypaisa.md §8), parsed with zod from the environment.
 *
 * The method is offered only when EASYPAISA_ENABLED=true and every required variable is present and valid
 * (v5 needs our RSA private key and Easypaisa's public key). Only the REST MA flow (EASYPAISA_FLOW=api) is
 * implemented; the hosted flows are documented options and are refused here.
 */
import type { KeyObject } from 'node:crypto';

import { z } from 'zod';

import { env, readEnvSource } from '../../../../config/env';
import { loadPrivateKey, loadPublicKey } from './crypto';

export interface EasypaisaConfig {
  env: 'sandbox' | 'production';
  baseUrl: string;
  /** Exact host that IPN `url` parameters must use. */
  ipnHost: string;
  /** IPN `url` path prefix. */
  ipnPathPrefix: string;
  /** Allow http:// IPN URLs (dev simulator only). */
  ipnAllowHttp: boolean;
  apiVersion: 'v5' | 'v4';
  storeId: string;
  accountNum: string;
  username: string;
  password: string;
  merchantPrivateKey: KeyObject | null;
  easypaisaPublicKey: KeyObject | null;
  hashKey: string | null;
  fallbackEmail: string;
  apiTimeoutMs: number;
}

const HOSTS = { sandbox: 'https://easypaystg.easypaisa.com.pk', production: 'https://easypay.easypaisa.com.pk' } as const;

const Schema = z.object({
  EASYPAISA_ENABLED: z.stringbool().optional(),
  EASYPAISA_ENV: z.enum(['sandbox', 'production']).optional(),
  EASYPAISA_ENVIRONMENT: z.enum(['sandbox', 'production']).optional(),
  EASYPAISA_BASE_URL: z.url().optional(),
  EASYPAISA_FLOW: z.enum(['api', 'tpg', 'legacy']).optional(),
  EASYPAISA_API_VERSION: z.enum(['v5', 'v4']).optional(),
  EASYPAISA_STORE_ID: z.string().regex(/^\d{1,12}$/, 'must be the numeric store id').optional(),
  EASYPAISA_ACCOUNT_NUM: z.string().max(40).optional(),
  EASYPAISA_API_USERNAME: z.string().max(200).optional(),
  EASYPAISA_API_PASSWORD: z.string().max(200).optional(),
  EASYPAISA_MERCHANT_PRIVATE_KEY: z.string().optional(),
  EASYPAISA_PUBLIC_KEY: z.string().optional(),
  EASYPAISA_HASH_KEY: z.string().optional(),
  EASYPAISA_FALLBACK_EMAIL: z.email().optional(),
  EASYPAISA_API_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(180_000).optional(),
});

export interface EasypaisaConfigState {
  config: EasypaisaConfig | null;
  problems: string[];
}

/** Parses the Easypaisa configuration (pure; tests pass crafted sources). */
export function parseEasypaisaConfig(source: Record<string, string> = readEnvSource()): EasypaisaConfigState {
  const parsed = Schema.safeParse(source);
  if (!parsed.success) return { config: null, problems: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) };
  const v = parsed.data;
  if (!v.EASYPAISA_ENABLED) return { config: null, problems: [] };
  const problems: string[] = [];
  const mode = v.EASYPAISA_ENV ?? v.EASYPAISA_ENVIRONMENT ?? 'sandbox';
  const apiVersion = v.EASYPAISA_API_VERSION ?? 'v5';
  const required: Array<[string, unknown]> = [
    ['EASYPAISA_STORE_ID', v.EASYPAISA_STORE_ID],
    ['EASYPAISA_ACCOUNT_NUM', v.EASYPAISA_ACCOUNT_NUM],
    ['EASYPAISA_API_USERNAME', v.EASYPAISA_API_USERNAME],
    ['EASYPAISA_API_PASSWORD', v.EASYPAISA_API_PASSWORD],
    ['EASYPAISA_FALLBACK_EMAIL', v.EASYPAISA_FALLBACK_EMAIL],
  ];
  if (apiVersion === 'v5') required.push(['EASYPAISA_MERCHANT_PRIVATE_KEY', v.EASYPAISA_MERCHANT_PRIVATE_KEY], ['EASYPAISA_PUBLIC_KEY', v.EASYPAISA_PUBLIC_KEY]);
  for (const [name, value] of required) if (!value) problems.push(`Easypaisa: ${name} is required when EASYPAISA_ENABLED=true`);
  if ((v.EASYPAISA_FLOW ?? 'api') !== 'api') problems.push('Easypaisa: only EASYPAISA_FLOW=api (REST Mobile Account) is supported');

  let baseUrl: string = HOSTS[mode];
  if (v.EASYPAISA_BASE_URL) {
    const override = new URL(v.EASYPAISA_BASE_URL);
    if (env.isProduction && (override.protocol !== 'https:' || !override.hostname.endsWith('.easypaisa.com.pk'))) {
      problems.push('Easypaisa: EASYPAISA_BASE_URL must be an https Easypaisa host in production');
    }
    baseUrl = v.EASYPAISA_BASE_URL.replace(/\/+$/, '');
  }
  if (mode === 'production' && new URL(baseUrl).hostname.includes('stg')) problems.push('Easypaisa: EASYPAISA_ENV=production but the base URL is the staging host');

  let merchantPrivateKey: KeyObject | null = null;
  let easypaisaPublicKey: KeyObject | null = null;
  try {
    if (v.EASYPAISA_MERCHANT_PRIVATE_KEY) merchantPrivateKey = loadPrivateKey(v.EASYPAISA_MERCHANT_PRIVATE_KEY);
  } catch {
    problems.push('Easypaisa: EASYPAISA_MERCHANT_PRIVATE_KEY is not a valid PEM private key');
  }
  try {
    if (v.EASYPAISA_PUBLIC_KEY) easypaisaPublicKey = loadPublicKey(v.EASYPAISA_PUBLIC_KEY);
  } catch {
    problems.push('Easypaisa: EASYPAISA_PUBLIC_KEY is not a valid public key');
  }
  if (problems.length) return { config: null, problems };
  const base = new URL(baseUrl);
  return {
    problems,
    config: {
      env: mode,
      baseUrl,
      ipnHost: base.host,
      ipnPathPrefix: `${base.pathname.replace(/\/+$/, '')}/easypay-service/rest/`,
      ipnAllowHttp: false,
      apiVersion,
      storeId: v.EASYPAISA_STORE_ID as string,
      accountNum: v.EASYPAISA_ACCOUNT_NUM as string,
      username: v.EASYPAISA_API_USERNAME as string,
      password: v.EASYPAISA_API_PASSWORD as string,
      merchantPrivateKey,
      easypaisaPublicKey,
      hashKey: v.EASYPAISA_HASH_KEY ?? null,
      fallbackEmail: v.EASYPAISA_FALLBACK_EMAIL as string,
      apiTimeoutMs: v.EASYPAISA_API_TIMEOUT_MS ?? 90_000,
    },
  };
}

let cached: EasypaisaConfigState | null = null;

/** The current Easypaisa configuration (memoized). */
export function easypaisaConfigState(): EasypaisaConfigState {
  cached ??= parseEasypaisaConfig();
  return cached;
}

/** Clears the memoized configuration (tests). */
export function resetEasypaisaConfigCache(): void {
  cached = null;
}
