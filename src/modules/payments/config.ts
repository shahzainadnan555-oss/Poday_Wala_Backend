/**
 * Payments module configuration shared by every adapter.
 *
 * - The development payment simulator is available ONLY when NODE_ENV !== "production" AND
 *   PAYMENT_SIMULATOR_ENABLED=true (src/config/env.ts already refuses to boot production with the flag on;
 *   {@link isPaymentSimulatorEnabled} re-checks both conditions at every use).
 * - Public URLs (callbacks, /pay pages) are derived from PUBLIC_API_URL.
 * - Short-lived page tokens (/pay/launch, /pay/simulator, /pay/return, invoice HTML) are HMACs with a key
 *   derived from JWT_ACCESS_SECRET (domain-separated, so no new secret is needed).
 */
import { createHmac } from 'node:crypto';

import { env } from '../../config/env';
import { timingSafeEqualStr } from '../../lib/crypto';
import { notFound } from '../../lib/errors';

/** True only outside production with PAYMENT_SIMULATOR_ENABLED=true. */
export function isPaymentSimulatorEnabled(): boolean {
  return !env.isProduction && env.paymentSimulator === true;
}

/** Throws 404 unless the simulator may run (never in production). */
export function assertSimulatorAllowed(): void {
  if (!isPaymentSimulatorEnabled()) throw notFound("This endpoint doesn't exist.");
}

/** Absolute URL on this API (PUBLIC_API_URL has no trailing slash). */
export function apiUrl(path: string): string {
  return `${env.PUBLIC_API_URL}${path.startsWith('/') ? path : `/${path}`}`;
}

/** Callback base for a provider, e.g. https://api.example.pk/api/v1/payments/callbacks/jazzcash */
export function callbackUrl(provider: string, path: string): string {
  return apiUrl(`/api/v1/payments/callbacks/${provider}/${path.replace(/^\//, '')}`);
}

/** podaywala://pay/<paymentId> */
export function appDeepLink(paymentId: string): string {
  return `${env.APP_DEEP_LINK_SCHEME}://pay/${paymentId}`;
}

/** <APP_WEB_URL>/pay/<paymentId> */
export function appWebLink(paymentId: string): string {
  return `${env.APP_WEB_URL}/pay/${paymentId}`;
}

// ---------------------------------------------------------------------------------------------------
// Signed page tokens
// ---------------------------------------------------------------------------------------------------

/** What a token authorizes. */
export type PageTokenPurpose = 'launch' | 'simulator' | 'return' | 'invoice';

/** Default lifetimes (seconds). */
export const PAGE_TOKEN_TTL: Record<PageTokenPurpose, number> = {
  launch: 30 * 60,
  simulator: 60 * 60,
  return: 30 * 60,
  invoice: 15 * 60,
};

let derivedKey: { source: string; key: Buffer } | null = null;
function tokenKey(): Buffer {
  if (!derivedKey || derivedKey.source !== env.JWT_ACCESS_SECRET) {
    derivedKey = {
      source: env.JWT_ACCESS_SECRET,
      key: createHmac('sha256', env.JWT_ACCESS_SECRET).update('poday-wala/payments/page-token/v1').digest(),
    };
  }
  return derivedKey.key;
}

function tokenSignature(purpose: PageTokenPurpose, subjectId: string, exp: number): string {
  return createHmac('sha256', tokenKey()).update(`${purpose}:${subjectId}:${exp}`).digest('base64url');
}

/** `<exp>.<sig>` - binds purpose + subject id + expiry. */
export function signPageToken(purpose: PageTokenPurpose, subjectId: string, ttlSeconds = PAGE_TOKEN_TTL[purpose], now = Date.now()): string {
  const exp = Math.floor(now / 1000) + ttlSeconds;
  return `${exp}.${tokenSignature(purpose, subjectId, exp)}`;
}

/** Verifies a page token (constant-time). */
export function verifyPageToken(token: unknown, purpose: PageTokenPurpose, subjectId: string, now = Date.now()): boolean {
  if (typeof token !== 'string' || token.length > 200) return false;
  const match = /^(\d{9,12})\.([A-Za-z0-9_-]{20,100})$/.exec(token);
  if (!match?.[1] || !match[2]) return false;
  const exp = Number(match[1]);
  if (!Number.isSafeInteger(exp) || exp * 1000 < now) return false;
  return timingSafeEqualStr(match[2], tokenSignature(purpose, subjectId, exp));
}

/** HMAC (hex) of a mobile number for "same wallet?" comparisons without storing the number in clear. */
export function walletFingerprint(e164: string): string {
  return createHmac('sha256', tokenKey()).update(`wallet:${e164}`).digest('hex').slice(0, 32);
}
