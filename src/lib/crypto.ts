/**
 * Cryptographic helpers (node:crypto only).
 *
 * - randomToken(): opaque URL-safe tokens (refresh tokens, launch tokens)
 * - randomDigits(): uniformly random numeric codes (OTP / email codes)
 * - sha256(), hmac(), timingSafeEqualStr()
 * - encryptField() / decryptField(): AES-256-GCM for sensitive columns (payout IBAN, CNIC) with
 *   FIELD_ENCRYPTION_KEY. Format: `enc:v1:<keyId>:<iv>:<tag>:<ciphertext>` (base64url parts).
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

import { env } from '../config/env';

/** Cryptographically random URL-safe token (base64url). 32 bytes → 43 characters. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Cryptographically random lowercase hex string (`bytes` * 2 characters). */
export function randomHex(bytes = 16): string {
  return randomBytes(bytes).toString('hex');
}

/** Uniformly random numeric code, e.g. randomDigits(6) → "048213" (leading zeros kept). */
export function randomDigits(length = 6): string {
  if (!Number.isInteger(length) || length < 1 || length > 12) throw new RangeError('length must be 1..12');
  let out = '';
  for (let i = 0; i < length; i += 1) out += String(randomInt(0, 10));
  return out;
}

/** SHA-256 digest as lowercase hex. */
export function sha256(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/** HMAC-SHA256 of `data` with `secret` (hex by default). */
export function hmac(secret: string | Buffer, data: string | Buffer, encoding: 'hex' | 'base64url' | 'base64' = 'hex'): string {
  return createHmac('sha256', secret).update(data).digest(encoding);
}

/** Constant-time string comparison (does not leak where the strings differ). */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const da = createHash('sha256').update(a, 'utf8').digest();
  const db = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(da, db) && a.length === b.length;
}

// ---------------------------------------------------------------------------------------------------
// Field encryption (AES-256-GCM)
// ---------------------------------------------------------------------------------------------------

const FIELD_PREFIX = 'enc:v1:';

function decodeKey(base64Key: string): Buffer {
  const key = Buffer.from(base64Key.trim(), /[-_]/.test(base64Key) ? 'base64url' : 'base64');
  if (key.length !== 32) throw new Error('FIELD_ENCRYPTION_KEY must decode to exactly 32 bytes');
  return key;
}

let cachedKey: { source: string; key: Buffer; keyId: string } | null = null;

function fieldKey(): { key: Buffer; keyId: string } {
  if (!cachedKey || cachedKey.source !== env.FIELD_ENCRYPTION_KEY) {
    const key = decodeKey(env.FIELD_ENCRYPTION_KEY);
    cachedKey = { source: env.FIELD_ENCRYPTION_KEY, key, keyId: sha256(key).slice(0, 8) };
  }
  return cachedKey;
}

/** True when `value` looks like the output of {@link encryptField}. */
export function isEncryptedField(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(FIELD_PREFIX);
}

/**
 * Encrypts a sensitive value. `context` (e.g. "payoutIban") is bound as additional authenticated data,
 * so a ciphertext cannot be moved to another column; pass the same context to {@link decryptField}.
 */
export function encryptField(plaintext: string, context = ''): string {
  const { key, keyId } = fieldKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  if (context) cipher.setAAD(Buffer.from(context, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${FIELD_PREFIX}${keyId}:${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`;
}

/** Decrypts a value produced by {@link encryptField}. Throws if it was tampered with or uses another key. */
export function decryptField(payload: string, context = ''): string {
  if (!isEncryptedField(payload)) throw new Error('Value is not an encrypted field');
  const [keyId, ivPart, tagPart, dataPart] = payload.slice(FIELD_PREFIX.length).split(':');
  if (!keyId || !ivPart || !tagPart || dataPart === undefined) throw new Error('Malformed encrypted field');
  const { key, keyId: currentKeyId } = fieldKey();
  if (keyId !== currentKeyId) throw new Error('Encrypted field was written with a different FIELD_ENCRYPTION_KEY');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivPart, 'base64url'));
  if (context) decipher.setAAD(Buffer.from(context, 'utf8'));
  decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(dataPart, 'base64url')), decipher.final()]).toString('utf8');
}
