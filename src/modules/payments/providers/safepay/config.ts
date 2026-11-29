/**
 * Safepay configuration (docs/integrations/cards-raast.md §9). One credential set serves CARD (hosted Express
 * Checkout) and RAAST. CARD_GATEWAY_PROVIDER selects the card adapter (safepay | jazzcash; empty = not
 * configured) and RAAST_PROVIDER the Raast provider (safepay; empty = not configured).
 */
import { z } from 'zod';

import { readEnvSource } from '../../../../config/env';

export interface SafepayConfig {
  env: 'sandbox' | 'production';
  apiBaseUrl: string;
  checkoutBaseUrl: string;
  apiKey: string;
  secretKey: string;
  webhookSecret: string;
  webhookSecretPrevious: string | null;
  cardIntent: 'CYBERSOURCE' | 'MPGS';
  cardMaxAmountPkr: number | null;
  raastExpiryMinutes: number;
  raastMaxAmountPkr: number | null;
  httpTimeoutMs: number;
}

const DEFAULTS = {
  sandbox: { api: 'https://sandbox.api.getsafepay.com', checkout: 'https://sandbox.api.getsafepay.com/embedded/' },
  production: { api: 'https://api.getsafepay.com', checkout: 'https://getsafepay.com/embedded/' },
} as const;

const Schema = z.object({
  CARD_GATEWAY_PROVIDER: z.string().optional(),
  RAAST_PROVIDER: z.string().optional(),
  SAFEPAY_ENV: z.enum(['sandbox', 'production']).optional(),
  SAFEPAY_API_BASE_URL: z.url().optional(),
  SAFEPAY_CHECKOUT_BASE_URL: z.url().optional(),
  SAFEPAY_API_KEY: z.string().max(200).optional(),
  SAFEPAY_SECRET_KEY: z.string().max(500).optional(),
  SAFEPAY_WEBHOOK_SECRET: z.string().max(500).optional(),
  SAFEPAY_WEBHOOK_SECRET_PREVIOUS: z.string().max(500).optional(),
  SAFEPAY_CARD_INTENT: z.enum(['CYBERSOURCE', 'MPGS']).optional(),
  SAFEPAY_CARD_MAX_AMOUNT_PKR: z.coerce.number().int().positive().optional(),
  SAFEPAY_RAAST_EXPIRY_MINUTES: z.coerce.number().int().min(1).max(180).optional(),
  SAFEPAY_RAAST_MAX_AMOUNT_PKR: z.coerce.number().int().positive().optional(),
  SAFEPAY_HTTP_TIMEOUT_MS: z.coerce.number().int().min(2_000).max(120_000).optional(),
});

export interface SafepayConfigState {
  config: SafepayConfig | null;
  /** CARD_GATEWAY_PROVIDER (lowercased) or null when empty. */
  cardProvider: 'safepay' | 'jazzcash' | null;
  /** RAAST_PROVIDER (lowercased) or null when empty. */
  raastProvider: 'safepay' | null;
  problems: string[];
}

/** Parses the Safepay configuration and the CARD / RAAST provider selectors. */
export function parseSafepayConfig(source: Record<string, string> = readEnvSource()): SafepayConfigState {
  const parsed = Schema.safeParse(source);
  if (!parsed.success) {
    return { config: null, cardProvider: null, raastProvider: null, problems: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) };
  }
  const v = parsed.data;
  const problems: string[] = [];
  const cardRaw = v.CARD_GATEWAY_PROVIDER?.toLowerCase() ?? null;
  const raastRaw = v.RAAST_PROVIDER?.toLowerCase() ?? null;
  const cardProvider = cardRaw === 'safepay' || cardRaw === 'jazzcash' ? cardRaw : null;
  const raastProvider = raastRaw === 'safepay' ? 'safepay' : null;
  if (cardRaw && !cardProvider) problems.push(`CARD_GATEWAY_PROVIDER "${cardRaw}" is not supported (use safepay or jazzcash)`);
  if (raastRaw && !raastProvider) problems.push(`RAAST_PROVIDER "${raastRaw}" is not supported (use safepay)`);
  const needsSafepay = cardProvider === 'safepay' || raastProvider === 'safepay';
  if (!needsSafepay) return { config: null, cardProvider, raastProvider, problems };
  for (const [name, value] of [
    ['SAFEPAY_API_KEY', v.SAFEPAY_API_KEY],
    ['SAFEPAY_SECRET_KEY', v.SAFEPAY_SECRET_KEY],
    ['SAFEPAY_WEBHOOK_SECRET', v.SAFEPAY_WEBHOOK_SECRET],
  ] as const) {
    if (!value) problems.push(`Safepay: ${name} is required when Safepay is selected`);
  }
  const mode = v.SAFEPAY_ENV ?? 'sandbox';
  const apiBaseUrl = (v.SAFEPAY_API_BASE_URL ?? DEFAULTS[mode].api).replace(/\/+$/, '');
  const checkoutBaseUrl = v.SAFEPAY_CHECKOUT_BASE_URL ?? DEFAULTS[mode].checkout;
  if (mode === 'production' && [apiBaseUrl, checkoutBaseUrl].some((u) => new URL(u).hostname.includes('sandbox'))) {
    problems.push('Safepay: SAFEPAY_ENV=production but a Safepay URL points to the sandbox');
  }
  if (problems.length) return { config: null, cardProvider, raastProvider, problems };
  return {
    cardProvider,
    raastProvider,
    problems,
    config: {
      env: mode,
      apiBaseUrl,
      checkoutBaseUrl,
      apiKey: v.SAFEPAY_API_KEY as string,
      secretKey: v.SAFEPAY_SECRET_KEY as string,
      webhookSecret: v.SAFEPAY_WEBHOOK_SECRET as string,
      webhookSecretPrevious: v.SAFEPAY_WEBHOOK_SECRET_PREVIOUS ?? null,
      cardIntent: v.SAFEPAY_CARD_INTENT ?? 'CYBERSOURCE',
      cardMaxAmountPkr: v.SAFEPAY_CARD_MAX_AMOUNT_PKR ?? 200_000,
      raastExpiryMinutes: v.SAFEPAY_RAAST_EXPIRY_MINUTES ?? 15,
      raastMaxAmountPkr: v.SAFEPAY_RAAST_MAX_AMOUNT_PKR ?? null,
      httpTimeoutMs: v.SAFEPAY_HTTP_TIMEOUT_MS ?? 15_000,
    },
  };
}

let cached: SafepayConfigState | null = null;

/** The current Safepay configuration (memoized). */
export function safepayConfigState(): SafepayConfigState {
  cached ??= parseSafepayConfig();
  return cached;
}

/** Clears the memoized configuration (tests). */
export function resetSafepayConfigCache(): void {
  cached = null;
}
