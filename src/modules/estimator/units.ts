/**
 * Estimator units & conversions - OWNER: ENGAGEMENT.
 *
 * Internal base units: AREA = sq ft, LENGTH = running ft, VOLUME = cubic ft, COUNT = pieces/plants,
 * LOAD = truckloads, DAYS = days, PROJECT = jobs. Exact factors (1 ft = 0.3048 m):
 *   1 sq m = 10.7639 sq ft · 1 m = 3.28084 ft · 1 cu m = 35.3147 cu ft · 1 cu ft = 28.3168 litres.
 */

export const FT_PER_M = 1 / 0.3048;
export const SQ_FT_PER_SQ_M = FT_PER_M ** 2;
export const CU_FT_PER_CU_M = FT_PER_M ** 3;
export const FT_PER_CM = FT_PER_M / 100;
export const FT_PER_MM = FT_PER_M / 1000;
export const FT_PER_INCH = 1 / 12;
export const LITRES_PER_CU_FT = 28.316846592;

/** What a quantity measures (in base units). */
export type MeasureKind = 'AREA' | 'LENGTH' | 'VOLUME' | 'COUNT' | 'LOAD' | 'DAYS' | 'PROJECT';

/** A measured quantity in base units. */
export interface Measure {
  kind: MeasureKind;
  value: number;
}

/** Display unit of each base measure. */
export const MEASURE_UNIT_LABEL: Record<MeasureKind, string> = {
  AREA: 'sq ft',
  LENGTH: 'ft',
  VOLUME: 'cu ft',
  COUNT: 'pcs',
  LOAD: 'truckloads',
  DAYS: 'days',
  PROJECT: 'jobs',
};

/** Rounds half-up to `decimals` places (non-negative values). */
export function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/** Area input of the calculators: a total area, or length × width. */
export type AreaInput =
  | { mode: 'AREA'; value: number; unit: 'SQ_FT' | 'SQ_M' }
  | { mode: 'DIMENSIONS'; length: number; width: number; unit: 'FT' | 'M' };

/** Area input → sq ft. */
export function areaSqFt(input: AreaInput): number {
  if (input.mode === 'AREA') return input.unit === 'SQ_FT' ? input.value : input.value * SQ_FT_PER_SQ_M;
  const length = input.unit === 'FT' ? input.length : input.length * FT_PER_M;
  const width = input.unit === 'FT' ? input.width : input.width * FT_PER_M;
  return length * width;
}

/** Human description of an area input, e.g. "30 ft × 15 ft (450 sq ft)". */
export function describeArea(input: AreaInput): string {
  const sqFt = roundTo(areaSqFt(input), 2);
  if (input.mode === 'AREA') {
    return input.unit === 'SQ_FT' ? `${formatNumber(input.value)} sq ft` : `${formatNumber(input.value)} sq m (${formatNumber(sqFt)} sq ft)`;
  }
  const unit = input.unit === 'FT' ? 'ft' : 'm';
  return `${formatNumber(input.length)} ${unit} × ${formatNumber(input.width)} ${unit} (${formatNumber(sqFt)} sq ft)`;
}

/** 1234.5 → "1,234.5" (at most 2 decimals). */
export function formatNumber(value: number): string {
  return roundTo(value, 2).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

/**
 * A measure expressed in a rate-card / product unit (unit code), or null when the unit measures
 * something else. Used for labour lines (no spec-based conversions here).
 */
export function measureInUnit(measure: Measure, unitCode: string): number | null {
  const v = measure.value;
  switch (measure.kind) {
    case 'AREA':
      if (unitCode === 'PER_SQ_FT') return v;
      if (unitCode === 'PER_SQ_M') return v / SQ_FT_PER_SQ_M;
      return null;
    case 'LENGTH':
      if (unitCode === 'PER_RUNNING_FT') return v;
      if (unitCode === 'PER_RUNNING_M' || unitCode === 'PER_METER') return v / FT_PER_M;
      return null;
    case 'VOLUME':
      if (unitCode === 'PER_CUBIC_FT') return v;
      if (unitCode === 'PER_CUBIC_M') return v / CU_FT_PER_CU_M;
      return null;
    case 'COUNT':
      return unitCode === 'PER_PIECE' || unitCode === 'PER_PLANT' ? v : null;
    case 'LOAD':
      return unitCode === 'PER_TRUCKLOAD' ? v : null;
    case 'DAYS':
      return unitCode === 'PER_DAY' ? v : null;
    case 'PROJECT':
      return unitCode === 'PER_PROJECT' ? v : null;
    default:
      return null;
  }
}
