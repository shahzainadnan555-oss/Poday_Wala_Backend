/**
 * JazzCash configuration (docs/integrations/jazzcash.md §12), parsed with zod from the environment.
 *
 * The adapter is "configured" only when merchant id, password and integrity salt are present (the return
 * URL defaults to PUBLIC_API_URL/api/v1/payments/callbacks/jazzcash/return). All URLs are overridable and
 * default to JazzCash's payment-orchestrator platform; production refuses sandbox hosts.
 */
import { z } from 'zod';

import { env, readEnvSource } from '../../../../config/env';
import { callbackUrl } from '../../config';

export interface JazzcashConfig {
  env: 'sandbox' | 'production';
  merchantId: string;
  password: string;
  integritySalt: string;
  subMerchantId: string;
  returnUrl: string;
  redirectUrl: string;
  mwalletUrl: string;
  inquiryUrl: string;
  walletRefundUrl: string;
  cardRefundUrl: string;
  /** "2.0" = CNIC enablement (customer mobile + last 6 CNIC digits); "1.1" = DoTransaction fallback. */
  walletApiVersion: '2.0' | '1.1';
  /** "api" = REST wallet call (WALLET_APPROVAL); "page" = Page Redirection with pp_TxnType=MWALLET (fallback). */
  walletFlow: 'api' | 'page';
  merchantMpin: string | null;
  txnExpiryMinutes: number | null;
  apiTimeoutMs: number;
}

const ORCHESTRATOR = {
  sandbox: 'https://onlinepayments-sandbox.jazzcash.com.pk/payment-orchestrator',
  production: 'https://onlinepayments.jazzcash.com.pk/payment-orchestrator',
} as const;

const optionalUrl = z.url().optional();

const Schema = z.object({
  JAZZCASH_ENV: z.enum(['sandbox', 'production']).optional(),
  JAZZCASH_ENVIRONMENT: z.enum(['sandbox', 'production']).optional(),
  JAZZCASH_MERCHANT_ID: z.string().max(10).optional(),
  JAZZCASH_PASSWORD: z.string().max(64).optional(),
  JAZZCASH_INTEGRITY_SALT: z.string().max(128).optional(),
  JAZZCASH_SUB_MERCHANT_ID: z.string().max(10).optional(),
  JAZZCASH_RETURN_URL: optionalUrl,
  JAZZCASH_REDIRECT_URL: optionalUrl,
  JAZZCASH_MWALLET_URL: optionalUrl,
  JAZZCASH_STATUS_INQUIRY_URL: optionalUrl,
  JAZZCASH_MWALLET_REFUND_URL: optionalUrl,
  JAZZCASH_CARD_REFUND_URL: optionalUrl,
  JAZZCASH_MWALLET_API_VERSION: z.enum(['2.0', '1.1']).optional(),
  JAZZCASH_WALLET_FLOW: z.enum(['api', 'page']).optional(),
  JAZZCASH_MERCHANT_MPIN: z.string().regex(/^\d{4}$/, 'must be the 4-digit merchant wallet MPIN').optional(),
  JAZZCASH_TXN_EXPIRY_MINUTES: z.coerce.number().int().min(5).max(129_600).optional(),
  JAZZCASH_API_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(180_000).optional(),
});

export interface JazzcashConfigState {
  config: JazzcashConfig | null;
  problems: string[];
}

/** Parses the JazzCash configuration from an env source (pure; used by tests with crafted input). */
export function parseJazzcashConfig(source: Record<string, string> = readEnvSource()): JazzcashConfigState {
  const parsed = Schema.safeParse(source);
  if (!parsed.success) {
    return { config: null, problems: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) };
  }
  const v = parsed.data;
  if (!v.JAZZCASH_MERCHANT_ID || !v.JAZZCASH_PASSWORD || !v.JAZZCASH_INTEGRITY_SALT) return { config: null, problems: [] };
  const mode = v.JAZZCASH_ENV ?? v.JAZZCASH_ENVIRONMENT ?? 'sandbox';
  const base = ORCHESTRATOR[mode];
  const walletApiVersion = v.JAZZCASH_MWALLET_API_VERSION ?? '2.0';
  const config: JazzcashConfig = {
    env: mode,
    merchantId: v.JAZZCASH_MERCHANT_ID,
    password: v.JAZZCASH_PASSWORD,
    integritySalt: v.JAZZCASH_INTEGRITY_SALT,
    subMerchantId: v.JAZZCASH_SUB_MERCHANT_ID ?? '',
    returnUrl: v.JAZZCASH_RETURN_URL ?? callbackUrl('jazzcash', 'return'),
    redirectUrl: v.JAZZCASH_REDIRECT_URL ?? `${base}/CustomerPortal/transactionmanagement/merchantform`,
    mwalletUrl: v.JAZZCASH_MWALLET_URL ?? `${base}/api/${walletApiVersion === '2.0' ? 'v2' : 'v1'}/rest/payments/m-wallet`,
    inquiryUrl: v.JAZZCASH_STATUS_INQUIRY_URL ?? `${base}/api/v2/rest/payments/status/inquiry`,
    walletRefundUrl: v.JAZZCASH_MWALLET_REFUND_URL ?? `${base}/api/v1/rest/payments/m-wallet/refund`,
    cardRefundUrl: v.JAZZCASH_CARD_REFUND_URL ?? `${base}/api/v1/rest/payments/mpgs/v2.0/authorize/refund`,
    walletApiVersion,
    walletFlow: v.JAZZCASH_WALLET_FLOW ?? 'api',
    merchantMpin: v.JAZZCASH_MERCHANT_MPIN ?? null,
    txnExpiryMinutes: v.JAZZCASH_TXN_EXPIRY_MINUTES ?? null,
    apiTimeoutMs: v.JAZZCASH_API_TIMEOUT_MS ?? 90_000,
  };
  const problems: string[] = [];
  const urls = [config.redirectUrl, config.mwalletUrl, config.inquiryUrl, config.walletRefundUrl, config.cardRefundUrl, config.returnUrl];
  if (mode === 'production' && urls.some((u) => new URL(u).hostname.includes('sandbox'))) {
    problems.push('JazzCash: JAZZCASH_ENV=production but a JazzCash URL points to a sandbox host');
  }
  if (env.isProduction && urls.some((u) => !u.startsWith('https://'))) problems.push('JazzCash: every JazzCash URL must use https:// in production');
  return { config: problems.length ? null : config, problems };
}

let cached: JazzcashConfigState | null = null;

/** The current JazzCash configuration (memoized; reset with resetJazzcashConfigCache in tests). */
export function jazzcashConfigState(): JazzcashConfigState {
  cached ??= parseJazzcashConfig();
  return cached;
}

/** Clears the memoized configuration (tests). */
export function resetJazzcashConfigCache(): void {
  cached = null;
}
