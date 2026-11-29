/**
 * Human-facing references (ARCHITECTURE.md §3 "IDs"): `PW-ORD-7K3D9Q`, `PW-PRJ-…`, `PW-INV-2026-000123`.
 *
 * Random refs use 6 characters of Crockford base32 (no I, L, O, U → easy to read aloud on the phone),
 * i.e. ~1.07 billion combinations per prefix. Uniqueness is enforced by the `@unique` ref columns;
 * {@link withUniqueRef} retries on the rare collision. Invoice numbers are sequential per year.
 */
import { randomInt } from 'node:crypto';

import { isUniqueViolation, type Tx } from './db';

/** Reference prefixes in use. */
export const REF_PREFIXES = {
  ORDER: 'ORD',
  /** OrderGroup (one checkout). */
  CHECKOUT: 'CHK',
  PROJECT: 'PRJ',
  QUOTATION: 'QTN',
  BOOKING: 'BKG',
  PAYMENT: 'PAY',
  REFUND: 'RFD',
  SETTLEMENT: 'STL',
  COMPLAINT: 'CMP',
  AI_SESSION: 'AID',
} as const;

/** A ref prefix such as "ORD". */
export type RefPrefix = (typeof REF_PREFIXES)[keyof typeof REF_PREFIXES];

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const REF_PATTERN = /^PW-([A-Z]{3})-([0-9A-HJKMNP-TV-Z]{6,12})$/;

/** Generates a random reference, e.g. generateRef('ORD') → "PW-ORD-7K3D9Q". */
export function generateRef(prefix: RefPrefix, length = 6): string {
  let code = '';
  for (let i = 0; i < length; i += 1) code += ALPHABET[randomInt(0, ALPHABET.length)];
  return `PW-${prefix}-${code}`;
}

/** True when `value` is a well-formed random ref (optionally with the given prefix). */
export function isRef(value: string, prefix?: RefPrefix): boolean {
  const match = REF_PATTERN.exec(value);
  return Boolean(match && (prefix === undefined || match[1] === prefix));
}

/**
 * Runs `create(ref)` with a fresh ref, retrying (up to `attempts` times) when the insert fails because
 * the `ref` column is already taken.
 *
 *   const order = await withUniqueRef('ORD', (ref) => tx.order.create({ data: { ref, ... } }));
 *
 * Note: inside an interactive transaction a failed INSERT aborts the transaction in PostgreSQL, so pass
 * a create that runs on the root client, or accept that a collision (≈1 in a billion) fails the request.
 */
export async function withUniqueRef<T>(prefix: RefPrefix, create: (ref: string) => Promise<T>, attempts = 5): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await create(generateRef(prefix));
    } catch (error) {
      if (!isUniqueViolation(error, 'ref')) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

/**
 * Atomically increments and returns a named counter. Call it inside the transaction that uses the value:
 * the row stays locked until commit, and a rollback also rolls the counter back (gap-free).
 */
export async function nextSequenceValue(tx: Tx, key: string): Promise<number> {
  const row = await tx.sequenceCounter.upsert({
    where: { key },
    create: { key, value: 1 },
    update: { value: { increment: 1 } },
    select: { value: true },
  });
  return row.value;
}

/** Calendar year of `date` in Pakistan time (Asia/Karachi). */
export function karachiYear(date: Date = new Date()): number {
  return Number(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric' }).format(date));
}

/** formatInvoiceNumber(2026, 123) → "PW-INV-2026-000123". */
export function formatInvoiceNumber(year: number, sequence: number): string {
  return `PW-INV-${year}-${String(sequence).padStart(6, '0')}`;
}

/** Next sequential invoice number for the (Karachi) year of `at`. Use inside the invoice transaction. */
export async function nextInvoiceNumber(tx: Tx, at: Date = new Date()): Promise<string> {
  const year = karachiYear(at);
  return formatInvoiceNumber(year, await nextSequenceValue(tx, `invoice:${year}`));
}
