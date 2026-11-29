/**
 * Small helpers shared by the payments core and the provider adapters (no I/O).
 */
import { maskPhone } from '../../lib/phone';

/** A plain JSON object (or null when `value` is not one). */
export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Reads a string field; numbers are stringified, everything else → null. Empty strings → null. */
export function str(value: unknown): string | null {
  if (typeof value === 'string') return value.length > 0 ? value : null;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/** Reads a finite number (numeric strings accepted). */
export function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

/** First non-null string among several (provider field-name variants). */
export function firstStr(record: Record<string, unknown> | null, ...keys: string[]): string | null {
  if (!record) return null;
  for (const key of keys) {
    const value = str(record[key]);
    if (value !== null) return value;
  }
  return null;
}

/** "+923001234567" → "03001234567" (the 11-digit local format JazzCash / Easypaisa / Raast IDs use). */
export function e164ToLocal(e164: string): string {
  if (!/^\+92\d{10}$/.test(e164)) throw new RangeError('Expected a +92 mobile number');
  return `0${e164.slice(3)}`;
}

/** Masked mobile for display: "+923001234567" → "0300 ***4567" style (never the full number). */
export function maskMobile(e164: string | null | undefined): string | null {
  if (!e164) return null;
  return maskPhone(e164);
}

/** Keeps ASCII letters, digits and spaces only (JazzCash pp_Description rules), collapsed and clipped. */
export function asciiText(value: string, max = 100): string {
  return value
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}

const karachiParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Karachi',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/** Date parts in Asia/Karachi. */
export function karachiDateParts(date: Date): { y: string; m: string; d: string; H: string; M: string; S: string } {
  const parts = Object.fromEntries(karachiParts.formatToParts(date).map((p) => [p.type, p.value]));
  return { y: parts.year ?? '', m: parts.month ?? '', d: parts.day ?? '', H: parts.hour ?? '', M: parts.minute ?? '', S: parts.second ?? '' };
}

/** yyyyMMddHHmmss in Pakistan time (JazzCash pp_TxnDateTime). */
export function karachiCompact(date: Date): string {
  const p = karachiDateParts(date);
  return `${p.y}${p.m}${p.d}${p.H}${p.M}${p.S}`;
}

/** dd/MM/yyyy hh:mm a in Pakistan time (Easypaisa response format, used by the simulator). */
export function karachiEasypaisa(date: Date): string {
  const p = karachiDateParts(date);
  const hour = Number(p.H);
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${p.d}/${p.m}/${p.y} ${String(h12).padStart(2, '0')}:${p.M} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** Formats "Rs 1,250". */
export function rupees(amount: number): string {
  return `Rs ${Math.round(amount).toLocaleString('en-US')}`;
}

/** Adds minutes. */
export function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * 60_000);
}

/** Adds milliseconds. */
export function addMs(date: Date, ms: number): Date {
  return new Date(date.getTime() + ms);
}

/** Error message for logs (never shown to users). */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Runs `promise` with a timeout; resolves `fallback` (and never rejects) when it takes too long or fails. */
export async function settleWithin<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.catch(() => fallback),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
