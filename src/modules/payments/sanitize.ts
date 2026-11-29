/**
 * Sanitizes provider payloads before they are stored in PaymentEvent.payload (ARCHITECTURE.md §2 rule 7,
 * §4 PaymentEvent "sanitized - never secrets, hashes or card data").
 *
 * - Secrets, hashes, signatures, tokens and card data are dropped ("[REDACTED]").
 * - Personal data (mobile numbers, CNIC digits, e-mails, payer identifiers) is masked.
 * - Depth and size are bounded.
 */
import { Prisma } from '../../lib/db';

const DROP = new Set(
  [
    'pp_password',
    'pp_securehash',
    'pp_merchantmpin',
    'pp_mpin',
    'pp_customercardnumber',
    'pp_customercardcvv',
    'pp_customercardexpiry',
    'signature',
    'x-sfpy-signature',
    'x-sfpy-merchant-secret',
    'tbt',
    'credentials',
    'authorization',
    'merchanthashedreq',
    'encryptedhashrequest',
    'hashkey',
    'auth_token',
    'password',
    'secret',
    'token_secret',
    'cvv',
    'cvc',
    'pan',
    'card_number',
    'cardnumber',
    'bin',
    'expiry',
    'card_expiry',
  ].map((k) => k.toLowerCase()),
);

const MASK_DIGITS = new Set(
  ['pp_mobilenumber', 'ppmpf_1', 'mobileaccountno', 'msisdn', 'mobilenum', 'mobilenumber', 'identifier', 'pp_customermobile', 'phone', 'payer_identifier'].map((k) =>
    k.toLowerCase(),
  ),
);
const MASK_CNIC = new Set(['pp_cnic', 'cnic', 'cniclast6']);
const MASK_EMAIL = new Set(['emailaddress', 'email', 'customer_email', 'emailaddr']);

function maskDigits(value: string): string {
  const compact = value.replace(/\s+/g, '');
  if (compact.length <= 4) return '****';
  return `${compact.slice(0, 4)}****${compact.slice(-3)}`;
}

function maskEmailValue(value: string): string {
  const at = value.indexOf('@');
  if (at <= 0) return '***';
  return `${value[0]}***${value.slice(at)}`;
}

function clean(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return null;
  if (depth > 6) return '[…]';
  if (typeof value === 'string') return value.length > 2000 ? `${value.slice(0, 2000)}…` : value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (Buffer.isBuffer(value)) return `[${value.length} bytes]`;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => clean(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      const lower = key.toLowerCase();
      if (DROP.has(lower)) {
        out[key] = inner === null || inner === undefined || inner === '' ? inner ?? null : '[REDACTED]';
      } else if (MASK_CNIC.has(lower)) {
        out[key] = typeof inner === 'string' && inner ? '******' : null;
      } else if (MASK_DIGITS.has(lower) && (typeof inner === 'string' || typeof inner === 'number')) {
        out[key] = String(inner) ? maskDigits(String(inner)) : '';
      } else if (MASK_EMAIL.has(lower) && typeof inner === 'string') {
        out[key] = inner ? maskEmailValue(inner) : '';
      } else {
        out[key] = clean(inner, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

/** Returns a JSON value safe to store in PaymentEvent.payload. */
export function sanitizeProviderPayload(value: unknown): Prisma.InputJsonValue {
  const cleaned = clean(value, 0);
  if (cleaned === null || cleaned === undefined) return {};
  return cleaned as Prisma.InputJsonValue;
}
