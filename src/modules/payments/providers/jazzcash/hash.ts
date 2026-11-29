/**
 * JazzCash pp_SecureHash (docs/integrations/jazzcash.md §4).
 *
 *   pp_SecureHash = HEX( HMAC-SHA256( key = IntegritySalt,
 *                    msg = IntegritySalt + "&" + values of all NON-EMPTY pp* fields sorted by field name, joined by "&" ) )
 *
 * - Every field whose name starts with "pp" (pp_*, ppmpf_*, ppmbf_*) except pp_SecureHash.
 * - Empty values (null / undefined / "" / whitespace-only) are skipped; kept values are used exactly as sent.
 * - Field names are sorted by ordinal (ASCII) comparison, never locale-aware.
 * - Numbers are stringified (JSON responses may carry numeric fields); objects are ignored.
 * - We send uppercase hex and compare case-insensitively in constant time.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Fields included in the hash, as [name, value] pairs sorted by name. */
export function jazzcashHashFields(fields: Record<string, unknown>): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [name, raw] of Object.entries(fields)) {
    if (!name.startsWith('pp') || name === 'pp_SecureHash') continue;
    let value: string | null = null;
    if (typeof raw === 'string') value = raw;
    else if (typeof raw === 'number' && Number.isFinite(raw)) value = String(raw);
    else if (typeof raw === 'boolean') value = String(raw);
    if (value === null || value.trim() === '') continue;
    out.push([name, value]);
  }
  out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return out;
}

/** The exact message that is HMAC'd: salt&v1&v2&…&vn. */
export function jazzcashHashMessage(salt: string, fields: Record<string, unknown>): string {
  return [salt, ...jazzcashHashFields(fields).map(([, value]) => value)].join('&');
}

/** Computes pp_SecureHash (uppercase hex). */
export function computeJazzcashHash(salt: string, fields: Record<string, unknown>): string {
  return createHmac('sha256', Buffer.from(salt, 'utf8')).update(Buffer.from(jazzcashHashMessage(salt, fields), 'utf8')).digest('hex').toUpperCase();
}

/** Verifies pp_SecureHash over the received pp* fields (case-insensitive, constant time). Empty → false. */
export function verifyJazzcashHash(salt: string, fields: Record<string, unknown>, provided?: unknown): boolean {
  const received = typeof provided === 'string' ? provided : typeof fields.pp_SecureHash === 'string' ? fields.pp_SecureHash : '';
  if (!/^[0-9a-fA-F]{64}$/.test(received)) return false;
  const expected = Buffer.from(computeJazzcashHash(salt, fields), 'utf8');
  const actual = Buffer.from(received.toUpperCase(), 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Returns a copy of `fields` with pp_SecureHash set. */
export function signJazzcashFields<T extends Record<string, unknown>>(salt: string, fields: T): T & { pp_SecureHash: string } {
  return { ...fields, pp_SecureHash: computeJazzcashHash(salt, fields) };
}
