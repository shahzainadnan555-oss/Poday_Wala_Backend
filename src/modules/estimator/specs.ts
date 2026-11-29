/**
 * Reading quantities from supplier product specs - OWNER: ENGAGEMENT.
 *
 * Product.specs is a supplier-entered key/value list ([{ "key": "Size", "value": "60 x 60 cm" }]).
 * Only values with an explicit unit are used; anything ambiguous returns null so the estimator lists
 * the product line under `missing` instead of guessing:
 *   - pieces per sq ft: "Pieces per sq ft: 4.5", "Coverage: 4.5 pcs/sq ft", "Coverage per piece: 0.25 sq ft",
 *     or the piece footprint from "Size: 60 x 60 cm" / "Dimensions: 200 x 100 x 60 mm" (first two numbers);
 *   - piece length: "Length: 2 ft";
 *   - volume per unit (bag / truckload): "Load: Approx. 300 cubic ft", "Volume: 50 litres", "1.5 cu m";
 *   - weight per unit: "Weight: 25 kg".
 */
import type { Prisma } from '../../lib/db';
import { CU_FT_PER_CU_M, FT_PER_CM, FT_PER_INCH, FT_PER_MM, LITRES_PER_CU_FT, SQ_FT_PER_SQ_M, FT_PER_M, roundTo } from './units';

/** One spec entry. */
export interface SpecEntry {
  key: string;
  value: string;
}

/** A value read from a spec, with the entry it came from (shown to the user). */
export interface SpecReading {
  value: number;
  source: string;
}

/** Parses Product.specs JSON (ignores malformed entries). */
export function readSpecs(json: Prisma.JsonValue | null | undefined): SpecEntry[] {
  if (!Array.isArray(json)) return [];
  const entries: SpecEntry[] = [];
  for (const item of json) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const { key, value } = item as Record<string, unknown>;
    if (typeof key === 'string' && (typeof value === 'string' || typeof value === 'number')) {
      entries.push({ key: key.trim(), value: String(value).trim() });
    }
  }
  return entries;
}

const NUM = String.raw`(\d+(?:\.\d+)?)`;
const LENGTH_UNIT = String.raw`(millimet(?:er|re)s?|centimet(?:er|re)s?|met(?:er|re)s?|mm|cm|m|inches|inch|in|"|feet|foot|ft|')`;

/** Normalises "1,000" → "1000" and unicode multiplication signs. */
function normalise(text: string): string {
  return text.replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/[×✕]/g, 'x').toLowerCase();
}

function lengthFactor(unit: string | undefined): number | null {
  if (!unit) return null;
  if (unit === 'mm' || unit.startsWith('millimet')) return FT_PER_MM;
  if (unit === 'cm' || unit.startsWith('centimet')) return FT_PER_CM;
  if (unit === 'm' || unit.startsWith('met')) return FT_PER_M;
  if (unit === 'in' || unit === 'inch' || unit === 'inches' || unit === '"') return FT_PER_INCH;
  if (unit === 'ft' || unit === 'feet' || unit === 'foot' || unit === "'") return 1;
  return null;
}

/** "2 ft" → 2, "60 cm" → 1.9685, "18 inch" → 1.5. Null when no number with a length unit is found. */
export function parseLengthFt(text: string): number | null {
  const match = new RegExp(`${NUM}\\s*${LENGTH_UNIT}(?![a-z])`, 'i').exec(normalise(text));
  if (!match) return null;
  const factor = lengthFactor(match[2]);
  const value = Number(match[1]);
  return factor && value > 0 ? value * factor : null;
}

/**
 * Footprint of a piece in sq ft from "L x W [x H] unit" (e.g. "60 x 60 cm", "200 x 100 x 60 mm",
 * "2 ft x 1 ft"). Null without an explicit unit.
 */
export function parseFootprintSqFt(text: string): number | null {
  const dim = `${NUM}\\s*${LENGTH_UNIT}?`;
  const sep = String.raw`\s*(?:x|\*|by)\s*`;
  const match = new RegExp(`${dim}${sep}${dim}(?:${sep}${dim})?`, 'i').exec(normalise(text));
  if (!match) return null;
  const [, a, ua, b, ub, , uc] = match;
  const fallback = uc ?? ub ?? ua;
  const fa = lengthFactor(ua ?? fallback);
  const fb = lengthFactor(ub ?? fallback);
  if (!fa || !fb) return null;
  const area = Number(a) * fa * Number(b) * fb;
  return area > 0 ? area : null;
}

/** "Approx. 300 cubic ft" → 300, "1.5 cu m" → 52.97, "50 litres" → 1.766. Null without a volume unit. */
export function parseVolumeCuFt(text: string): number | null {
  const value = normalise(text);
  const cuFt = new RegExp(`${NUM}\\s*(?:cubic\\s*f(?:ee|oo)?t|cu\\.?\\s*ft|cft|ft3|ft³)`).exec(value);
  if (cuFt) return Number(cuFt[1]) > 0 ? Number(cuFt[1]) : null;
  const cuM = new RegExp(`${NUM}\\s*(?:cubic\\s*met(?:er|re)s?|cu\\.?\\s*m(?![a-z])|m3|m³)`).exec(value);
  if (cuM) return Number(cuM[1]) > 0 ? Number(cuM[1]) * CU_FT_PER_CU_M : null;
  const litres = new RegExp(`${NUM}\\s*(?:litres?|liters?|ltrs?|l)(?![a-z])`).exec(value);
  if (litres) return Number(litres[1]) > 0 ? Number(litres[1]) / LITRES_PER_CU_FT : null;
  return null;
}

/** "25 kg" → 25, "1 ton" → 1000, "500 g" → 0.5. Null without a weight unit. */
export function parseWeightKg(text: string): number | null {
  const value = normalise(text);
  const kg = new RegExp(`${NUM}\\s*(?:kgs?|kilograms?|kilos?)(?![a-z])`).exec(value);
  if (kg) return Number(kg[1]) > 0 ? Number(kg[1]) : null;
  const tons = new RegExp(`${NUM}\\s*(?:tons?|tonnes?)(?![a-z])`).exec(value);
  if (tons) return Number(tons[1]) > 0 ? Number(tons[1]) * 1000 : null;
  const grams = new RegExp(`${NUM}\\s*(?:g|grams?)(?![a-z])`).exec(value);
  if (grams) return Number(grams[1]) > 0 ? Number(grams[1]) / 1000 : null;
  return null;
}

function describe(entry: SpecEntry): string {
  return `${entry.key}: ${entry.value}`;
}

const PER_SQ_FT = String.raw`(?:sq\.?\s*f(?:ee|oo)?t|sqft|square\s*f(?:ee|oo)t|ft2|ft²)`;
const PER_SQ_M = String.raw`(?:sq\.?\s*m(?![a-z])|sqm|square\s*met(?:er|re)s?|m2|m²)`;
const PIECES = String.raw`(?:pieces?|pcs?|nos|tiles?|pavers?|bricks?|blocks?|stones?)`;

/** Pieces needed per sq ft, from an explicit coverage spec or from the piece size. */
export function piecesPerSqFt(specs: readonly SpecEntry[]): SpecReading | null {
  for (const entry of specs) {
    const text = normalise(`${entry.key} ${entry.value}`);
    // "Pieces per sq ft: 4.5" / "Coverage: 4.5 pcs per sq ft"
    const perFt = new RegExp(`${PIECES}\\s*(?:per|/)\\s*${PER_SQ_FT}`).test(text);
    const perM = new RegExp(`${PIECES}\\s*(?:per|/)\\s*${PER_SQ_M}`).test(text);
    if (perFt || perM) {
      const number = new RegExp(NUM).exec(normalise(entry.value));
      const n = number ? Number(number[1]) : 0;
      if (n > 0) return { value: perFt ? n : n / SQ_FT_PER_SQ_M, source: describe(entry) };
    }
    // "Coverage per piece: 0.25 sq ft"
    if (/(?:coverage|area|covers?)\s*(?:per|\/|of each|each)\s*(?:piece|pc|tile|paver|unit)/.test(text)) {
      const value = normalise(entry.value);
      const ft = new RegExp(`${NUM}\\s*${PER_SQ_FT}`).exec(value);
      const m = new RegExp(`${NUM}\\s*${PER_SQ_M}`).exec(value);
      const sqFt = ft ? Number(ft[1]) : m ? Number(m[1]) * SQ_FT_PER_SQ_M : 0;
      if (sqFt > 0) return { value: 1 / sqFt, source: describe(entry) };
    }
  }
  for (const entry of specs) {
    if (!/^(?:size|dimensions?|tile size|paver size|piece size)$/i.test(entry.key)) continue;
    const footprint = parseFootprintSqFt(entry.value);
    if (footprint) return { value: 1 / footprint, source: describe(entry) };
  }
  return null;
}

/** Length of one piece in ft (kerb stones, edging, rolls). */
export function pieceLengthFt(specs: readonly SpecEntry[]): SpecReading | null {
  for (const entry of specs) {
    if (!/^(?:length|piece length|roll length|length per piece)$/i.test(entry.key)) continue;
    const ft = parseLengthFt(entry.value);
    if (ft) return { value: ft, source: describe(entry) };
  }
  return null;
}

/** Volume of one unit (bag / truckload) in cu ft. */
export function unitVolumeCuFt(specs: readonly SpecEntry[]): SpecReading | null {
  for (const entry of specs) {
    if (!/load|capacity|volume|quantity|contents?|bag size|pack size/i.test(entry.key)) continue;
    const cuFt = parseVolumeCuFt(entry.value);
    if (cuFt) return { value: cuFt, source: describe(entry) };
  }
  return null;
}

/** Weight of one unit (bag) in kg. */
export function unitWeightKg(specs: readonly SpecEntry[]): SpecReading | null {
  for (const entry of specs) {
    if (!/weight|net wt|pack size|bag size/i.test(entry.key)) continue;
    const kg = parseWeightKg(entry.value);
    if (kg) return { value: kg, source: describe(entry) };
  }
  return null;
}

/** Rounded reading for notes, e.g. 4.6451 → "4.65". */
export function readingText(value: number): string {
  return String(roundTo(value, 2));
}
