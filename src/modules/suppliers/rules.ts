/**
 * Product rules shared by suppliers, product detail, cart and checkout - OWNER: COMMERCE.
 *
 * - Purchasability (ARCHITECTURE.md §4 Product): status ACTIVE, supplier APPROVED and its user ACTIVE
 *   (not suspended / deleted), category active, not quote-only ("Price on quotation" items are listed but
 *   never bought) and - when stock is tracked - stockQuantity >= minOrderQty.
 * - Quantity rules: a valid quantity q satisfies q >= min, q = min + k * step (k a whole number),
 *   q <= max (when set) and q <= stock (when tracked). Decimal quantities are allowed only for units
 *   measured in AREA, VOLUME, WEIGHT or LENGTH, with at most 3 decimal places; COUNT, LOAD, PROJECT and
 *   TIME units use whole numbers.
 * - Floating point: quantities are rounded to 3 decimals and compared with a small tolerance.
 */
import { prisma, type Prisma, type ProductStatus, type UnitDimension, type UserStatus, type VerificationStatus } from '../../lib/db';

/** Maximum decimal places of a quantity. */
export const QTY_DECIMALS = 3;
/** Comparison tolerance for float quantities. */
export const QTY_EPSILON = 1e-6;
/** Sanity ceiling for any quantity (1 million units). */
export const MAX_QUANTITY = 1_000_000;
/** A tracked product is "low on stock" when fewer than this many minimum orders remain. */
export const LOW_STOCK_MIN_ORDER_MULTIPLE = 3;

/** Unit dimensions that accept decimal quantities. */
export const DECIMAL_DIMENSIONS: ReadonlySet<UnitDimension> = new Set<UnitDimension>(['AREA', 'VOLUME', 'WEIGHT', 'LENGTH']);

/** True when quantities of a unit with this dimension may have decimals (e.g. 12.5 sq ft). */
export function unitAllowsDecimals(dimension: UnitDimension): boolean {
  return DECIMAL_DIMENSIONS.has(dimension);
}

/** Rounds a quantity to {@link QTY_DECIMALS} decimals. */
export function roundQty(value: number): number {
  const factor = 10 ** QTY_DECIMALS;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/** True when `value` has at most `decimals` decimal places (within float tolerance). */
export function hasAtMostDecimals(value: number, decimals = QTY_DECIMALS): boolean {
  const factor = 10 ** decimals;
  return Math.abs(value * factor - Math.round(value * factor)) < 1e-6;
}

/** "1000" → "1,000", "12.5" → "12.5". */
export function formatQty(value: number): string {
  const rounded = roundQty(value);
  return rounded.toLocaleString('en-US', { maximumFractionDigits: QTY_DECIMALS });
}

/** formatQtyWithUnit(50, 'sq ft') → "50 sq ft". */
export function formatQtyWithUnit(value: number, unitShortLabel: string): string {
  return `${formatQty(value)} ${unitShortLabel}`;
}

/** The quantity rules of a product. */
export interface QuantityRules {
  min: number;
  step: number;
  max: number | null;
  allowsDecimals: boolean;
  unitShortLabel: string;
}

/** Product fields needed for quantity rules. */
export interface QuantityRuleSource {
  minOrderQty: number;
  stepQty: number;
  maxOrderQty: number | null;
}

/** Builds the quantity rules of a product sold in `unit`. */
export function quantityRulesOf(product: QuantityRuleSource, unit: { dimension: UnitDimension; shortLabel: string }): QuantityRules {
  return {
    min: product.minOrderQty,
    step: product.stepQty > 0 ? product.stepQty : 1,
    max: product.maxOrderQty,
    allowsDecimals: unitAllowsDecimals(unit.dimension),
    unitShortLabel: unit.shortLabel,
  };
}

/** True when `quantity` lies on the grid min, min + step, min + 2·step, … */
export function isOnStepGrid(quantity: number, rules: Pick<QuantityRules, 'min' | 'step'>): boolean {
  const k = (quantity - rules.min) / rules.step;
  return k > -QTY_EPSILON && Math.abs(k - Math.round(k)) < 1e-6;
}

/** Largest valid quantity ≤ `limit` on the step grid (also ≤ max), or null when even `min` exceeds it. */
export function floorToGrid(limit: number, rules: Pick<QuantityRules, 'min' | 'step' | 'max'>): number | null {
  const cap = rules.max !== null ? Math.min(limit, rules.max) : limit;
  if (cap + QTY_EPSILON < rules.min) return null;
  const k = Math.floor((cap - rules.min) / rules.step + 1e-9);
  return roundQty(rules.min + k * rules.step);
}

/** Smallest valid quantity ≥ `value` on the grid (ignores max/stock). */
export function ceilToGrid(value: number, rules: Pick<QuantityRules, 'min' | 'step'>): number {
  if (value <= rules.min + QTY_EPSILON) return roundQty(rules.min);
  const k = Math.ceil((value - rules.min) / rules.step - 1e-9);
  return roundQty(rules.min + k * rules.step);
}

/** Product fields needed for stock & purchasability decisions. */
export interface StockSource extends QuantityRuleSource {
  stockQuantity: number;
  trackInventory: boolean;
}

/**
 * The most a customer can buy in one order: the largest grid quantity within maxOrderQty and (when
 * tracked) the stock. `null` = no limit (untracked stock and no max). 0 = nothing can be bought.
 */
export function maxPurchasableQuantity(product: StockSource, rules: QuantityRules): number | null {
  let limit = Number.POSITIVE_INFINITY;
  if (product.maxOrderQty !== null) limit = Math.min(limit, product.maxOrderQty);
  if (product.trackInventory) limit = Math.min(limit, product.stockQuantity);
  if (limit === Number.POSITIVE_INFINITY) return null;
  return floorToGrid(limit, rules) ?? 0;
}

/** Customer-facing stock status. Untracked products (made to order) are always IN_STOCK. */
export type StockStatus = 'IN_STOCK' | 'LOW_STOCK' | 'OUT_OF_STOCK';

/** Stock status of a product. */
export function stockStatusOf(product: Pick<StockSource, 'stockQuantity' | 'trackInventory' | 'minOrderQty'>): StockStatus {
  if (!product.trackInventory) return 'IN_STOCK';
  if (product.stockQuantity + QTY_EPSILON < product.minOrderQty) return 'OUT_OF_STOCK';
  if (product.stockQuantity + QTY_EPSILON < product.minOrderQty * LOW_STOCK_MIN_ORDER_MULTIPLE) return 'LOW_STOCK';
  return 'IN_STOCK';
}

/** Why a quantity is not acceptable. */
export type QuantityProblemCode = 'INVALID' | 'DECIMALS' | 'BELOW_MIN' | 'STEP' | 'ABOVE_MAX' | 'STOCK';

/** A quantity problem with a user-safe message. */
export interface QuantityProblem {
  code: QuantityProblemCode;
  message: string;
}

/** Validates `quantity` against the product's rules and stock. Returns null when it is acceptable. */
export function checkQuantity(quantity: number, rules: QuantityRules, product: StockSource): QuantityProblem | null {
  const unit = rules.unitShortLabel;
  if (!Number.isFinite(quantity) || quantity <= 0) return { code: 'INVALID', message: 'Enter a quantity greater than zero.' };
  if (quantity > MAX_QUANTITY) return { code: 'INVALID', message: 'This quantity is too large.' };
  if (!rules.allowsDecimals && !Number.isInteger(roundQty(quantity))) {
    return { code: 'DECIMALS', message: `This product is sold per ${unit}. Use whole numbers.` };
  }
  if (!hasAtMostDecimals(quantity)) return { code: 'DECIMALS', message: 'Use at most 3 decimal places.' };
  if (quantity + QTY_EPSILON < rules.min) {
    return { code: 'BELOW_MIN', message: `The minimum order is ${formatQtyWithUnit(rules.min, unit)}.` };
  }
  if (!isOnStepGrid(quantity, rules)) {
    const examples = [0, 1, 2].map((k) => formatQty(roundQty(rules.min + k * rules.step))).join(', ');
    return { code: 'STEP', message: `Order in steps of ${formatQtyWithUnit(rules.step, unit)} (${examples} …).` };
  }
  if (rules.max !== null && quantity - QTY_EPSILON > rules.max) {
    return { code: 'ABOVE_MAX', message: `The maximum per order is ${formatQtyWithUnit(rules.max, unit)}.` };
  }
  if (product.trackInventory && quantity - QTY_EPSILON > product.stockQuantity) {
    const max = maxPurchasableQuantity(product, rules);
    return {
      code: 'STOCK',
      message: max && max > 0 ? `Only ${formatQtyWithUnit(max, unit)} can be ordered right now.` : 'This product is out of stock.',
    };
  }
  return null;
}

/** Why a product can or cannot be bought. */
export type AvailabilityCode = 'AVAILABLE' | 'OUT_OF_STOCK' | 'NOT_LISTED' | 'SUPPLIER_UNAVAILABLE' | 'QUOTE_ONLY';

/** Customer message for a "price on quotation" item (cart refusal, cart issue, product detail). */
export const QUOTE_ONLY_MESSAGE = 'This item is priced on quotation. Request a quote instead.';
/** Price label shown instead of a price for quote-only items. */
export const QUOTE_ONLY_PRICE_LABEL = 'Get quote on WhatsApp';

/** Purchasability verdict with a user-safe message. */
export interface ProductAvailability {
  purchasable: boolean;
  code: AvailabilityCode;
  message: string;
}

/** Minimal product + supplier shape for {@link productAvailability}. */
export interface AvailabilitySource extends StockSource {
  status: ProductStatus;
  category?: { active: boolean } | null;
  supplier: { verificationStatus: VerificationStatus; user: { status: UserStatus } };
  /** "Price on quotation" item: listed (visible) but never purchasable, whatever the stock. */
  quoteOnly?: boolean;
}

/** Decides whether a product is purchasable right now (ARCHITECTURE.md §4). */
export function productAvailability(product: AvailabilitySource): ProductAvailability {
  if (product.status !== 'ACTIVE' || product.category?.active === false) {
    return { purchasable: false, code: 'NOT_LISTED', message: 'This product is not available right now.' };
  }
  if (product.supplier.verificationStatus !== 'APPROVED' || product.supplier.user.status !== 'ACTIVE') {
    return { purchasable: false, code: 'SUPPLIER_UNAVAILABLE', message: 'This item is not available right now.' };
  }
  if (product.quoteOnly) return { purchasable: false, code: 'QUOTE_ONLY', message: QUOTE_ONLY_MESSAGE };
  if (product.trackInventory && product.stockQuantity + QTY_EPSILON < product.minOrderQty) {
    return { purchasable: false, code: 'OUT_OF_STOCK', message: 'This product is out of stock.' };
  }
  return { purchasable: true, code: 'AVAILABLE', message: 'Available' };
}

/**
 * Prisma filter for listed products a customer may see (same rules as {@link productAvailability}); quote-only
 * items are included (they are listed with "Price on quotation" even without stock) - not purchasable.
 */
export function purchasableProductWhere(): Prisma.ProductWhereInput {
  return {
    status: 'ACTIVE',
    category: { active: true },
    supplier: { verificationStatus: 'APPROVED', user: { status: 'ACTIVE' } },
    OR: [{ trackInventory: false }, { quoteOnly: true }, { stockQuantity: { gte: prisma.product.fields.minOrderQty } }],
  };
}

/** Line amount in whole PKR: round-half-up(unitPrice × quantity). */
export function lineAmount(unitPrice: number, quantity: number): number {
  return Math.round(Number((unitPrice * quantity).toFixed(6)));
}

/** "Discount" shown next to compareAtPrice (whole percent), or null. */
export function discountPercentOf(price: number, compareAtPrice: number | null): number | null {
  if (compareAtPrice === null || compareAtPrice <= price || compareAtPrice <= 0) return null;
  return Math.round(((compareAtPrice - price) / compareAtPrice) * 100);
}
