/**
 * Supplier data validation helpers - OWNER: COMMERCE.
 *
 * - Pakistani IBAN: "PK" + 2 check digits + 4-letter bank code + 16 alphanumerics (24 characters), and
 *   the ISO 13616 mod-97 checksum must be 1 (catches typos). Spaces/dashes are ignored, stored uppercase.
 * - CNIC: 13 digits, accepted as "12345-1234567-1" or "1234512345671".
 * - NTN: 7 digits + check digit ("1234567-8") or a 13-digit CNIC-based NTN.
 * - Slugs: lowercase ASCII words joined by "-".
 */
import { z } from 'zod';

/** Error message for an invalid IBAN. */
export const IBAN_MESSAGE = 'Enter a valid Pakistani IBAN, e.g. PK36SCBL0000001123456702 (24 characters).';
/** Error message for an invalid CNIC. */
export const CNIC_MESSAGE = 'Enter a valid 13-digit CNIC number, e.g. 35202-1234567-1.';
/** Error message for an invalid NTN. */
export const NTN_MESSAGE = 'Enter a valid NTN, e.g. 1234567-8.';

const PK_IBAN_PATTERN = /^PK\d{2}[A-Z]{4}[A-Z0-9]{16}$/;

/** Removes spaces and dashes and uppercases. */
export function compactIban(value: string): string {
  return value.replace(/[\s-]+/g, '').toUpperCase();
}

/** ISO 13616 mod-97 remainder of an IBAN (1 = valid). */
export function ibanMod97(iban: string): number {
  const rearranged = `${iban.slice(4)}${iban.slice(0, 4)}`;
  let remainder = 0;
  for (const char of rearranged) {
    const code = char >= 'A' && char <= 'Z' ? String(char.charCodeAt(0) - 55) : char;
    for (const digit of code) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder;
}

/** Normalised PK IBAN, or null when it is not a valid Pakistani IBAN. */
export function normalizePkIban(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const iban = compactIban(value);
  if (!PK_IBAN_PATTERN.test(iban)) return null;
  return ibanMod97(iban) === 1 ? iban : null;
}

/** zod: any accepted IBAN input → compact uppercase IBAN. */
export const zPkIban = z
  .string()
  .trim()
  .max(40)
  .refine((value) => normalizePkIban(value) !== null, { message: IBAN_MESSAGE })
  .transform((value) => normalizePkIban(value) as string);

/** 13 CNIC digits, or null. */
export function normalizeCnic(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^(\d{5}-?\d{7}-?\d)$/.test(trimmed)) return null;
  return trimmed.replace(/-/g, '');
}

/** zod: CNIC input → 13 digits. */
export const zCnic = z
  .string()
  .trim()
  .max(20)
  .refine((value) => normalizeCnic(value) !== null, { message: CNIC_MESSAGE })
  .transform((value) => normalizeCnic(value) as string);

/** zod: optional NTN ("1234567-8" or 13 digits), stored as typed (trimmed, uppercase). */
export const zNtn = z
  .string()
  .trim()
  .max(20)
  .refine((value) => /^(\d{7}-?\d|\d{5}-?\d{7}-?\d)$/.test(value), { message: NTN_MESSAGE });

/** "Margalla Nursery & Plants" → "margalla-nursery-plants". */
export function slugify(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
}

/** Valid store slug: 3-60 chars, lowercase letters/digits separated by single dashes. */
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** zod: storefront slug chosen by the supplier. */
export const zSlug = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, 'Use at least 3 characters.')
  .max(60, 'Use at most 60 characters.')
  .regex(SLUG_PATTERN, 'Use lowercase letters, numbers and single dashes only.');

/**
 * Picks the first free slug among base, base-2, base-3, … given the slugs already taken that start
 * with `base` (falls back to a random suffix).
 */
export function firstFreeSlug(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}
