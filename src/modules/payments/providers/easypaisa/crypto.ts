/**
 * Easypaisa cryptography (docs/integrations/easypaisa.md §3).
 *
 * v5 REST (SHA256withRSA, RSASSA-PKCS1-v1_5, 2048-bit keys):
 * - Serialize the `request` object ONCE (compact JSON), sign those exact UTF-8 bytes with our private key,
 *   send `{"request":<reqText>,"signature":"<single Base64>"}` built by string concatenation.
 * - Verify responses on the RAW body text: locate the value of "response" with a string-aware brace matcher
 *   (key order may be signature-first), verify those bytes with Easypaisa's public key; if that fails, try once
 *   more with whitespace outside string literals removed. Never mark a payment from an unverified response.
 *
 * Hosted checkout hash (`encryptedHashRequest` / legacy `merchantHashedReq`): AES/ECB/PKCS5 with the portal
 * hash key (AES-128 for 16-char keys), Base64 output. Implemented + unit tested; the hosted flow itself is
 * not used by the API flow we build.
 */
import { createCipheriv, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';

/** Loads a PEM private key given as PEM (possibly with literal "\n") or as Base64 of the PEM. */
export function loadPrivateKey(value: string): KeyObject {
  return createPrivateKey(normalizePem(value));
}

/** Loads a PEM public key given as PEM (possibly with literal "\n") or as Base64 of the PEM / DER SPKI. */
export function loadPublicKey(value: string): KeyObject {
  const pem = normalizePem(value);
  if (pem.includes('-----BEGIN')) return createPublicKey(pem);
  return createPublicKey({ key: Buffer.from(value.replace(/\s+/g, ''), 'base64'), format: 'der', type: 'spki' });
}

function normalizePem(value: string): string {
  const trimmed = value.trim();
  if (trimmed.includes('-----BEGIN')) return trimmed.replace(/\\n/g, '\n');
  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
    if (decoded.includes('-----BEGIN')) return decoded.trim();
  } catch {
    /* not base64 */
  }
  return trimmed;
}

/** Single-Base64 SHA256withRSA signature of `text` (344 chars for RSA-2048). */
export function signText(text: string, privateKey: KeyObject): string {
  return sign('sha256', Buffer.from(text, 'utf8'), privateKey).toString('base64');
}

/** Verifies a Base64 SHA256withRSA signature over `text`. */
export function verifyText(text: string, signatureB64: string, publicKey: KeyObject): boolean {
  try {
    return verify('sha256', Buffer.from(text, 'utf8'), publicKey, Buffer.from(signatureB64, 'base64'));
  } catch {
    return false;
  }
}

/** Builds the v5 envelope: returns the exact request text that was signed and the body to send. */
export function buildSignedEnvelope(request: Record<string, string>, privateKey: KeyObject): { requestText: string; body: string; signature: string } {
  const requestText = JSON.stringify(request);
  const signature = signText(requestText, privateKey);
  return { requestText, signature, body: `{"request":${requestText},"signature":${JSON.stringify(signature)}}` };
}

/**
 * Returns the raw JSON text of the value of top-level key `key` in `raw` (objects only), using a
 * string-aware scanner, or null when absent. Does not re-serialize anything.
 */
export function extractTopLevelObjectText(raw: string, key: string): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let stringStart = -1;
  let lastKey: string | null = null;
  let expectValueFor: string | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        inString = false;
        if (depth === 1) lastKey = raw.slice(stringStart + 1, i);
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      stringStart = i;
      continue;
    }
    if (ch === ':' && depth === 1) {
      expectValueFor = lastKey;
      continue;
    }
    if (ch === '{') {
      if (depth === 1 && expectValueFor === key) {
        const end = matchingBrace(raw, i);
        return end === -1 ? null : raw.slice(i, end + 1);
      }
      depth += 1;
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      continue;
    }
    if (ch === ',' && depth === 1) {
      expectValueFor = null;
      lastKey = null;
    }
  }
  return null;
}

function matchingBrace(raw: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Removes whitespace outside string literals. */
export function stripJsonWhitespace(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (!/\s/.test(ch)) out += ch;
  }
  return out;
}

/** Verification of a v5 response envelope. */
export interface EnvelopeVerification {
  verified: boolean;
  /** Which canonical form verified ("raw" | "compact"), or null. */
  variant: 'raw' | 'compact' | null;
  responseText: string | null;
  response: Record<string, unknown> | null;
}

/** Verifies `{"response":{…},"signature":"…"}` (any key order) on the raw text. */
export function verifySignedEnvelope(rawBody: string, publicKey: KeyObject): EnvelopeVerification {
  const responseText = extractTopLevelObjectText(rawBody, 'response');
  let parsed: Record<string, unknown> | null = null;
  let signature: string | null = null;
  try {
    const whole = JSON.parse(rawBody) as Record<string, unknown>;
    signature = typeof whole.signature === 'string' ? whole.signature : null;
    parsed = whole.response && typeof whole.response === 'object' ? (whole.response as Record<string, unknown>) : null;
  } catch {
    return { verified: false, variant: null, responseText, response: null };
  }
  if (!responseText || !signature) return { verified: false, variant: null, responseText, response: parsed };
  if (verifyText(responseText, signature, publicKey)) return { verified: true, variant: 'raw', responseText, response: parsed };
  const compact = stripJsonWhitespace(responseText);
  if (compact !== responseText && verifyText(compact, signature, publicKey)) return { verified: true, variant: 'compact', responseText, response: parsed };
  return { verified: false, variant: null, responseText, response: parsed };
}

/** AES/ECB/PKCS5 Base64 of `plaintext` with the portal hash key (AES-128/192/256 by key length). */
export function easypaisaHostedHash(plaintext: string, hashKey: string): string {
  const key = Buffer.from(hashKey, 'utf8');
  const algorithm = key.length === 16 ? 'aes-128-ecb' : key.length === 24 ? 'aes-192-ecb' : key.length === 32 ? 'aes-256-ecb' : null;
  if (!algorithm) throw new RangeError('The Easypaisa hash key must be 16, 24 or 32 characters');
  const cipher = createCipheriv(algorithm, key, null);
  return Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]).toString('base64');
}

/** `key=value&…` in alphabetical key order with raw (non URL-encoded) values, skipping absent optional fields. */
export function easypaisaHashPlaintext(fields: Record<string, string | null | undefined>): string {
  return Object.keys(fields)
    .filter((key) => fields[key] !== undefined && fields[key] !== null && fields[key] !== '')
    .sort()
    .map((key) => `${key}=${fields[key] as string}`)
    .join('&');
}
