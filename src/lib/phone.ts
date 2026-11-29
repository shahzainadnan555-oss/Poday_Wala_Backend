/**
 * Pakistani mobile numbers (ARCHITECTURE.md §2 rule 1, §3 "Phone input").
 *
 * Accepted inputs: 03001234567, 3001234567, +923001234567, 923001234567, 00923001234567, with optional
 * spaces, dashes, dots or parentheses. Output: E.164 (+923001234567). Only numbers that libphonenumber's
 * full metadata classifies as Pakistani MOBILE numbers are accepted - landlines, UAN and toll-free
 * numbers and foreign numbers are rejected.
 */
import parsePhoneNumberFromString from 'libphonenumber-js/max';
import { z } from 'zod';

import { badRequest, type AppError } from './errors';

/** User-facing validation message. */
export const PK_MOBILE_MESSAGE = 'Enter a valid Pakistani mobile number, e.g. 0300 1234567.';

/**
 * Normalises a Pakistani mobile number to E.164 (`+923001234567`), or returns null when the input is
 * not a valid Pakistani mobile number.
 */
export function normalizePkMobile(input: string | null | undefined): string | null {
  if (typeof input !== 'string') return null;
  let candidate = input.trim().replace(/[\s\-().]/g, '');
  if (!candidate || candidate.length > 20) return null;
  if (/^00\d+$/.test(candidate)) candidate = `+${candidate.slice(2)}`;
  else if (/^92\d{10}$/.test(candidate)) candidate = `+${candidate}`;
  if (!/^\+?\d+$/.test(candidate)) return null;

  const parsed = parsePhoneNumberFromString(candidate, 'PK');
  if (!parsed || parsed.country !== 'PK' || !parsed.isValid()) return null;
  if (parsed.getType() !== 'MOBILE') return null;
  return parsed.number;
}

/** True when `input` is a valid Pakistani mobile number in any accepted format. */
export function isPkMobile(input: string | null | undefined): boolean {
  return normalizePkMobile(input) !== null;
}

/** Normalises or throws 400 VALIDATION_ERROR (with `details.fields[field]`). */
export function requirePkMobile(input: string | null | undefined, field = 'phone'): string {
  const normalized = normalizePkMobile(input);
  if (!normalized) throw invalidPhoneError(field);
  return normalized;
}

function invalidPhoneError(field: string): AppError {
  return badRequest(PK_MOBILE_MESSAGE, { fields: { [field]: PK_MOBILE_MESSAGE } });
}

/** zod schema: any accepted input → E.164 string. */
export const zPkMobile = z
  .string()
  .trim()
  .refine((value) => isPkMobile(value), { message: PK_MOBILE_MESSAGE })
  .transform((value) => normalizePkMobile(value) as string);

/** "+923001234567" → "0300 1234567" (national format for display). */
export function formatPkMobileNational(e164: string): string {
  const digits = e164.replace(/^\+92/, '');
  return /^\d{10}$/.test(digits) ? `0${digits.slice(0, 3)} ${digits.slice(3)}` : e164;
}

/** "+923001234567" → "+92 300 ****567" (for logs, notifications and support screens). */
export function maskPhone(e164: string | null | undefined): string {
  if (!e164) return '';
  const match = /^\+92(\d{3})(\d{4})(\d{3})$/.exec(e164);
  if (!match) return e164.length > 4 ? `${'*'.repeat(e164.length - 3)}${e164.slice(-3)}` : '****';
  return `+92 ${match[1]} ****${match[3]}`;
}
