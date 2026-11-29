/**
 * Product colour options - OWNER: COMMERCE.
 *
 * Some products are sold in colours (Bougainvillea: Red / Pink / White / Orange). The colour is a choice
 * the customer must make, like a size, but it NEVER changes the price (the size or product price applies).
 *
 * Rules (server-side truth):
 *   - Product.colorOptions is a JSON list of { name, hex }. Names come only from {@link COLOR_PALETTE}
 *     (docs/plant-taxonomy.json "colors"); hex is always the palette's value (clients cannot set it).
 *   - A product has at most {@link MAX_COLOR_OPTIONS} colours; [] = no colour choice.
 *   - Cart / checkout: `color` is required when the product has colours and must be one of them (matched
 *     ignoring case, stored as the canonical palette name); it is rejected for products without colours.
 *   - Orders snapshot the colour name (OrderItem.color), so later edits never change past orders.
 */
import type { Prisma } from '../../lib/db';
import { badRequest } from '../../lib/errors';

/** One colour as stored on a product and sent to clients. */
export interface ProductColorDTO {
  /** Canonical palette name, e.g. "Pink". */
  name: string;
  /** Swatch colour (#RRGGBB). "Mixed" and "Variegated" are drawn as patterns by the app; hex is their fallback. */
  hex: string;
}

/** The shared colour palette (names from docs/plant-taxonomy.json, in that order). */
export const COLOR_PALETTE: readonly ProductColorDTO[] = [
  { name: 'Red', hex: '#C8312F' },
  { name: 'Pink', hex: '#E68FAC' },
  { name: 'White', hex: '#F7F4EC' },
  { name: 'Yellow', hex: '#F2C531' },
  { name: 'Orange', hex: '#EE8434' },
  { name: 'Purple', hex: '#7D3C98' },
  { name: 'Lavender', hex: '#B9A6DA' },
  { name: 'Blue', hex: '#3E6FCF' },
  { name: 'Peach', hex: '#F6BC9B' },
  { name: 'Maroon', hex: '#7B1E2C' },
  { name: 'Magenta', hex: '#C41D7F' },
  { name: 'Mixed', hex: '#C9A27E' },
  { name: 'Green', hex: '#4E8B47' },
  { name: 'Variegated', hex: '#A9C77F' },
  { name: 'Black', hex: '#2A2A2A' },
];

/** Most colours one product can offer. */
export const MAX_COLOR_OPTIONS = 12;

const PALETTE_BY_KEY = new Map(COLOR_PALETTE.map((color) => [color.name.toLowerCase(), color]));

/** Palette entry for a name (ignoring case and surrounding spaces), or undefined. */
export function paletteColor(name: string | null | undefined): ProductColorDTO | undefined {
  if (typeof name !== 'string') return undefined;
  return PALETTE_BY_KEY.get(name.trim().toLowerCase());
}

/** Reads Product.colorOptions defensively (unknown / malformed entries are skipped; hex from the palette). */
export function parseColorOptions(value: Prisma.JsonValue | null | undefined): ProductColorDTO[] {
  if (!Array.isArray(value)) return [];
  const out: ProductColorDTO[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const name = typeof item === 'string' ? item : item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, unknown>).name : undefined;
    const color = paletteColor(typeof name === 'string' ? name : undefined);
    if (!color || seen.has(color.name)) continue;
    seen.add(color.name);
    out.push({ name: color.name, hex: color.hex });
  }
  return out;
}

/** One colour in a supplier / import request: a palette name, or { name } (any hex sent is ignored). */
export type ColorOptionInput = string | { name: string; hex?: string | null };

/**
 * Validates a colour list (supplier create / update, plant import) and returns the JSON to store:
 * palette names only (ignoring case), no duplicates, at most {@link MAX_COLOR_OPTIONS}. Throws 400 with
 * field details (`colorOptions.<index>`).
 */
export function normalizeColorOptions(inputs: readonly ColorOptionInput[], field = 'colorOptions'): ProductColorDTO[] {
  const fields: Record<string, string> = {};
  const out: ProductColorDTO[] = [];
  const seen = new Set<string>();
  if (inputs.length > MAX_COLOR_OPTIONS) fields[field] = `Add at most ${MAX_COLOR_OPTIONS} colours.`;
  inputs.forEach((input, index) => {
    const name = typeof input === 'string' ? input : input.name;
    const color = paletteColor(name);
    if (!color) {
      fields[`${field}.${index}`] = `"${String(name).trim()}" is not one of our colours. Choose from: ${COLOR_PALETTE.map((c) => c.name).join(', ')}.`;
      return;
    }
    if (seen.has(color.name)) {
      fields[`${field}.${index}`] = `${color.name} is listed twice.`;
      return;
    }
    seen.add(color.name);
    out.push({ name: color.name, hex: color.hex });
  });
  const first = Object.values(fields)[0];
  if (first) throw badRequest(first, { fields });
  return out;
}

/** "Red, Pink or White". */
function orList(names: readonly string[]): string {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}` : (names[0] ?? '');
}

/**
 * Resolves the colour of a cart line against the product's options: required when the product has
 * colours (must be one of them, ignoring case → canonical name); must be absent when it has none.
 * Throws 400 with `fields.color` and a `reason` (COLOR_REQUIRED / COLOR_INVALID / NO_COLORS).
 */
export function resolveColorChoice(options: readonly ProductColorDTO[], color: string | null | undefined): ProductColorDTO | null {
  const wanted = typeof color === 'string' && color.trim() !== '' ? color.trim() : null;
  if (options.length === 0) {
    if (!wanted) return null;
    const message = 'This product does not come in colours.';
    throw badRequest(message, { fields: { color: message }, reason: 'NO_COLORS' });
  }
  if (!wanted) {
    const message = `Please choose a colour (${orList(options.map((option) => option.name))}).`;
    throw badRequest(message, { fields: { color: message }, reason: 'COLOR_REQUIRED' });
  }
  const match = options.find((option) => option.name.toLowerCase() === wanted.toLowerCase());
  if (!match) {
    const message = `This product comes in ${orList(options.map((option) => option.name))}. Please choose one of these colours.`;
    throw badRequest(message, { fields: { color: message }, reason: 'COLOR_INVALID' });
  }
  return match;
}

/** Hex swatch of a colour name (palette value), or null for unknown names. */
export function colorHexOf(name: string | null | undefined): string | null {
  return paletteColor(name)?.hex ?? null;
}

/** "Bougainvillea" + "Medium" + "Pink" → "Bougainvillea · Medium · Pink" (parts that are missing are skipped). */
export function lineDisplayName(productName: string, variantLabel: string | null | undefined, color?: string | null): string {
  return [productName, variantLabel, color].filter((part): part is string => typeof part === 'string' && part.trim() !== '').join(' · ');
}
