/**
 * Money helpers (ARCHITECTURE.md §3 "Money").
 *
 * - Every amount is an integer number of whole Pakistani Rupees (PKR). There are no paisa in the DB.
 * - Rates/percentages are integer basis points: 1000 bps = 10%.
 * - Rounding is half-up at calculation boundaries (as `Math.round` does for non-negative values).
 * - Providers that need paisa get `toPaisa(amount)` = amount * 100.
 * - USD API costs are integer micro-dollars.
 */

/** Sanity ceiling for a single amount (1 billion PKR). */
export const MAX_RUPEES = 1_000_000_000;

/** Basis points in 100%. */
export const BPS_DENOMINATOR = 10_000;

/** True when `value` is a non-negative safe integer number of rupees. */
export function isRupees(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_RUPEES;
}

/**
 * Asserts that `value` is a valid whole-rupee amount. Throws a RangeError (a programming error → 500),
 * because amounts are computed by the server, never accepted blindly from clients.
 */
export function assertRupees(value: unknown, label = 'amount'): asserts value is number {
  if (!isRupees(value)) {
    throw new RangeError(`${label} must be a non-negative whole number of rupees (got ${String(value)})`);
  }
}

/** Validates basis points 0..10000. */
export function assertBps(value: unknown, label = 'rateBps'): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > BPS_DENOMINATOR) {
    throw new RangeError(`${label} must be an integer between 0 and ${BPS_DENOMINATOR} (got ${String(value)})`);
  }
}

/** Rounds to whole rupees, half-up (2.5 → 3). */
export function roundRupees(value: number): number {
  if (!Number.isFinite(value)) throw new RangeError(`Cannot round non-finite amount ${value}`);
  return Math.round(value);
}

/**
 * `amount * bps / 10000`, rounded half-up using exact integer arithmetic.
 * applyBps(1005, 700) = 70 (70.35) · applyBps(15, 1000) = 2 (1.5 rounds up).
 */
export function applyBps(amount: number, bps: number): number {
  assertRupees(amount);
  assertBps(bps);
  return Math.floor((amount * bps + BPS_DENOMINATOR / 2) / BPS_DENOMINATOR);
}

/** 1000 → 10 (percent). */
export function bpsToPercent(bps: number): number {
  return bps / 100;
}

/** 10 → 1000, 7.5 → 750. */
export function percentToBps(percent: number): number {
  return Math.round(percent * 100);
}

/** 1000 → "10%", 750 → "7.5%". */
export function formatBps(bps: number): string {
  return `${Number((bps / 100).toFixed(2))}%`;
}

/** Rupees → paisa for providers that expect minor units. */
export function toPaisa(rupees: number): number {
  assertRupees(rupees);
  return rupees * 100;
}

/** Sum of whole-rupee amounts (validated). */
export function sumRupees(values: readonly number[]): number {
  let total = 0;
  for (const value of values) {
    assertRupees(value);
    total += value;
  }
  assertRupees(total, 'total');
  return total;
}

/**
 * Splits `total` across `weights` proportionally in whole rupees (largest-remainder method); the parts
 * always sum exactly to `total`. Ties go to the largest weight first, then the earliest index.
 *
 *   allocateProportionally(100, [1, 1, 1]) → [34, 33, 33]
 */
export function allocateProportionally(total: number, weights: readonly number[]): number[] {
  assertRupees(total, 'total');
  if (weights.length === 0) throw new RangeError('weights must not be empty');
  const weightSum = weights.reduce((sum, w) => {
    if (!(w >= 0) || !Number.isFinite(w)) throw new RangeError('weights must be finite and non-negative');
    return sum + w;
  }, 0);
  if (weightSum === 0) throw new RangeError('weights must not all be zero');

  const raw = weights.map((w) => (total * w) / weightSum);
  const parts = raw.map((value) => Math.floor(value));
  let remainder = total - parts.reduce((a, b) => a + b, 0);
  const order = raw
    .map((value, index) => ({ index, fraction: value - Math.floor(value), weight: weights[index] ?? 0 }))
    .sort((a, b) => b.fraction - a.fraction || b.weight - a.weight || a.index - b.index);
  for (const { index } of order) {
    if (remainder <= 0) break;
    parts[index] = (parts[index] ?? 0) + 1;
    remainder -= 1;
  }
  return parts;
}

/** Micro-dollars (1 USD = 1,000,000) → whole PKR at `usdToPkr`. */
export function microUsdToPkr(costUsdMicros: number, usdToPkr: number): number {
  return Math.round((costUsdMicros * usdToPkr) / 1_000_000);
}

/** USD (decimal) → integer micro-dollars. */
export function usdToMicros(usd: number): number {
  return Math.round(usd * 1_000_000);
}

function groupThousands(value: number): string {
  return Math.abs(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** formatPKR(1250) → "Rs 1,250" · formatPKR(-500) → "-Rs 500" (same format as the app). */
export function formatPKR(amount: number): string {
  const rounded = Math.round(amount);
  return `${rounded < 0 ? '-' : ''}Rs ${groupThousands(rounded)}`;
}
