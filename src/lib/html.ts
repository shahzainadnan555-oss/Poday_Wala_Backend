/**
 * Safe HTML building for the few server-rendered pages and emails (payment launch/return pages, printable
 * invoices, branded email templates).
 *
 *   const page = html`<h1>${title}</h1><p>Paid digitally via ${methodLabel}</p>${rawHtml(trustedFragment)}`;
 *
 * Every interpolated value is escaped unless wrapped with {@link rawHtml} (use that only for markup you
 * built yourself with `html`). Arrays are joined after escaping each item.
 */

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;',
};

/** Escapes text for HTML element content and quoted attribute values. null/undefined → "". */
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"'`]/g, (char) => ESCAPES[char] ?? char);
}

/** Trusted HTML that {@link html} inserts without escaping. */
export class RawHtml {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

/** Marks a string as trusted HTML (never pass user input). */
export function rawHtml(value: string): RawHtml {
  return new RawHtml(value);
}

function renderValue(value: unknown): string {
  if (value instanceof RawHtml) return value.value;
  if (Array.isArray(value)) return value.map(renderValue).join('');
  return escapeHtml(value);
}

/** Tagged template that escapes every interpolation; returns {@link RawHtml} so fragments can be nested. */
export function html(strings: TemplateStringsArray, ...values: unknown[]): RawHtml {
  let out = strings[0] ?? '';
  values.forEach((value, index) => {
    out += renderValue(value) + (strings[index + 1] ?? '');
  });
  return new RawHtml(out);
}
