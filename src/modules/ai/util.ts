/**
 * Small helpers of the AI module - OWNER: AI.
 */

/** Pakistan Standard Time is UTC+05:00 all year (no daylight saving since 2009). */
const KARACHI_OFFSET_MS = 5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Start of the current calendar day in Asia/Karachi, as a UTC instant. */
export function karachiDayStart(now: Date = new Date()): Date {
  const local = now.getTime() + KARACHI_OFFSET_MS;
  return new Date(Math.floor(local / DAY_MS) * DAY_MS - KARACHI_OFFSET_MS);
}

/** Start of the next calendar day in Asia/Karachi. */
export function karachiNextDayStart(now: Date = new Date()): Date {
  return new Date(karachiDayStart(now).getTime() + DAY_MS);
}

/** Resolves after `ms` milliseconds (0 resolves on the next tick). */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** Truncates to `max` characters (adds "…" when cut). */
export function clip(value: string, max: number): string {
  const text = value.trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…` : text;
}

/**
 * Removes personal contact details from customer free text before it is used in a prompt
 * (openai.md §12.2 / §13.15: never put names, addresses or phone numbers in prompts): phone-like digit
 * runs, e-mail addresses and links. Also collapses whitespace and removes quote characters that could
 * break out of the quoted "customer wish" slot.
 */
export function sanitizeCustomerText(value: string | null | undefined, max = 500): string | null {
  if (!value) return null;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/https?:\/\/\S+|www\.\S+/gi, '[link removed]')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email removed]')
    .replace(/\+?\d[\d\s-]{6,}\d/g, '[number removed]')
    .replace(/["“”`]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned ? clip(cleaned, max) : null;
}

/** Whole number ≥ 0 or null. */
export function positiveOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** Rounds to `decimals` places. */
export function roundTo(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** Message of an unknown error (never includes stacks). */
export function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : 'Unknown error';
}
