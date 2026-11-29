/**
 * Safepay webhook signature (docs/integrations/cards-raast.md §6.1):
 *
 *   X-SFPY-SIGNATURE = lowercase-hex( HMAC-SHA512( key = webhook shared secret, msg = payload ) )
 *
 * The signed input is documented two ways [CONFLICT S10/S19], so we accept any of:
 *   (a) the raw body bytes, (b) JSON.stringify(JSON.parse(raw)), (c) JSON.stringify(JSON.parse(raw).data) (legacy SDK)
 * each tested against the current secret and then the previous one (rotation overlap). Every candidate needs
 * the secret, so accepting several does not weaken authenticity - and a webhook only TRIGGERS an
 * authenticated status inquiry, which is the source of truth.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** Lowercase hex HMAC-SHA512. */
export function computeSafepaySignature(secret: string, message: string | Buffer): string {
  return createHmac('sha512', Buffer.from(secret, 'utf8')).update(message).digest('hex');
}

/** Which signing input matched. */
export type SafepaySignatureCandidate = 'raw' | 'normalized' | 'data';

/** Result of {@link verifySafepayWebhookSignature}. */
export interface SafepaySignatureCheck {
  valid: boolean;
  candidate: SafepaySignatureCandidate | null;
  /** Index of the secret that matched (0 = current, 1 = previous). */
  secretIndex: number | null;
}

function equalHex(a: string, b: string): boolean {
  const x = Buffer.from(a.toLowerCase(), 'utf8');
  const y = Buffer.from(b.toLowerCase(), 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Verifies X-SFPY-SIGNATURE over the raw body with the given secrets (current first). */
export function verifySafepayWebhookSignature(rawBody: Buffer, signature: unknown, secrets: ReadonlyArray<string | null | undefined>): SafepaySignatureCheck {
  if (typeof signature !== 'string' || !/^[0-9a-fA-F]{128}$/.test(signature.trim())) return { valid: false, candidate: null, secretIndex: null };
  const provided = signature.trim();
  const candidates: Array<[SafepaySignatureCandidate, Buffer]> = [['raw', rawBody]];
  try {
    const parsed = JSON.parse(rawBody.toString('utf8')) as { data?: unknown };
    candidates.push(['normalized', Buffer.from(JSON.stringify(parsed), 'utf8')]);
    if (parsed && typeof parsed === 'object' && 'data' in parsed) candidates.push(['data', Buffer.from(JSON.stringify(parsed.data), 'utf8')]);
  } catch {
    /* raw only */
  }
  for (let index = 0; index < secrets.length; index += 1) {
    const secret = secrets[index];
    if (!secret) continue;
    for (const [candidate, message] of candidates) {
      if (equalHex(computeSafepaySignature(secret, message), provided)) return { valid: true, candidate, secretIndex: index };
    }
  }
  return { valid: false, candidate: null, secretIndex: null };
}
