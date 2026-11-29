/**
 * Cart evaluation engine - OWNER: COMMERCE. Shared by GET /cart, checkout preview and checkout so the
 * customer always sees exactly what will be ordered (server-side truth for prices, quantities and fees).
 *
 * For every cart line (live product state):
 *   - not purchasable (inactive, store unavailable, out of stock) → UNAVAILABLE (excluded);
 *   - a quote-only ("Price on quotation") item → UNAVAILABLE (excluded) with issue code QUOTE_ONLY;
 *   - more than can be bought now (stock / max) → ADJUSTED down to the largest valid quantity (included,
 *     warning); off the step grid after a rule change → ADJUSTED down to the grid;
 *   - below the (new) minimum or otherwise invalid → INVALID_QUANTITY (excluded; the customer edits it);
 * then per supplier, for a known delivery location:
 *   - supplier does not deliver there → NOT_DELIVERABLE (all its lines excluded);
 *   - subtotal below the area's minOrderAmount → BELOW_MIN_ORDER (all its lines excluded);
 *   - delivery fee = area fee once (if any included line is SUPPLIER_AREA_FEE) + per-line charges.
 * Excluded lines stay in the cart; checkout orders included lines only.
 */
import type { Db, DeliveryChargeType, Prisma } from '../../lib/db';
import { formatPKR } from '../../lib/money';
import { lineDeliveryCharge, quoteDelivery, type DeliveryLocation, type DeliveryQuoteDTO } from '../suppliers/delivery';
import {
  categoryRefSelect,
  productImagesInclude,
  subcategoryRefSelect,
  supplierSummarySelect,
  toProductSummaryDTO,
  toQuantityRulesDTO,
  toSupplierSummaryDTO,
  type ProductSummaryDTO,
  type QuantityRulesDTO,
  type SupplierSummaryDTO,
} from '../suppliers/dto';
import {
  checkQuantity,
  floorToGrid,
  formatQtyWithUnit,
  lineAmount,
  maxPurchasableQuantity,
  productAvailability,
  quantityRulesOf,
  roundQty,
  type QuantityRules,
} from '../suppliers/rules';
import { colorHexOf, parseColorOptions } from '../suppliers/colors';
import { activeVariantsArgs, variantDisplayName, variantStockSource } from '../suppliers/variants';

/** Prisma include for cart items (live product, supplier and its delivery areas). */
export const cartItemInclude = {
  variant: true,
  product: {
    include: {
      unit: true,
      category: { select: categoryRefSelect },
      subcategory: { select: subcategoryRefSelect },
      images: { ...productImagesInclude, take: 1 },
      variants: activeVariantsArgs,
      supplier: {
        select: {
          ...supplierSummarySelect,
          deliveryAreas: { include: { city: { select: { name: true, status: true } }, area: { select: { name: true } } } },
        },
      },
    },
  },
} satisfies Prisma.CartItemInclude;

/** A cart item loaded with {@link cartItemInclude}. */
export type CartItemRow = Prisma.CartItemGetPayload<{ include: typeof cartItemInclude }>;
/** The product of a cart item. */
export type CartProductRow = CartItemRow['product'];

/** State of a cart line. */
export type CartLineState = 'OK' | 'ADJUSTED' | 'UNAVAILABLE' | 'INVALID_QUANTITY' | 'NOT_DELIVERABLE' | 'BELOW_MIN_ORDER';

/** A cart / checkout issue (WARNING = still ordered, ERROR = left out until fixed). */
export interface CartIssueDTO {
  /** QUOTE_ONLY: a "Price on quotation" item - remove it and request a quote instead. */
  code: CartLineState | 'NO_DELIVERY_LOCATION' | 'QUOTE_ONLY';
  severity: 'WARNING' | 'ERROR';
  message: string;
  itemId?: string;
  productId?: string;
  supplierId?: string;
}

/** One evaluated line (internal; mapped to CartLineDTO / checkout snapshots). */
export interface EvaluatedLine {
  item: CartItemRow;
  product: CartProductRow;
  /** The chosen size (null for products without sizes). */
  variant: CartItemRow['variant'];
  /** "Bougainvillea · Medium · Pink" (product name when there is no size / colour). */
  displayName: string;
  rules: QuantityRules;
  maxPurchasable: number | null;
  requestedQuantity: number;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  deliveryCharge: number;
  state: CartLineState;
  included: boolean;
  message: string | null;
}

/** One evaluated supplier group. */
export interface EvaluatedGroup {
  supplier: CartProductRow['supplier'];
  lines: EvaluatedLine[];
  delivery: DeliveryQuoteDTO | null;
  /** The supplier area fee charged once (0 when no included SUPPLIER_AREA_FEE line). */
  areaFee: number;
  subtotal: number;
  deliveryFee: number | null;
  total: number;
  etaDays: number | null;
  leadTimeDays: number;
  /** At least one line will be ordered. */
  included: boolean;
}

/** Result of {@link evaluateCart}. */
export interface CartEvaluation {
  cartId: string | null;
  updatedAt: Date | null;
  location: DeliveryLocation | null;
  groups: EvaluatedGroup[];
  issues: CartIssueDTO[];
  totals: { itemCount: number; includedItemCount: number; subtotal: number; deliveryTotal: number | null; total: number };
  canCheckout: boolean;
}

function evaluateLine(item: CartItemRow): EvaluatedLine {
  const product = item.product;
  const variant = item.variant;
  const rules = quantityRulesOf(product, product.unit);
  // Stock and price come from the chosen size when there is one (server-side truth).
  const source = variantStockSource(product, variant);
  const unitPrice = variant ? variant.price : product.price;
  const sizeProblem =
    variant && (!variant.active || variant.productId !== product.id)
      ? 'This size is no longer available. Remove it and choose another size.'
      : !variant && product.variants.length > 0
        ? 'This product now comes in sizes. Remove it and add it again with the size you want.'
        : null;
  // Colour: must still be one of the product's colours (the colour never changes the price).
  const colorOptions = parseColorOptions(product.colorOptions);
  const colorProblem =
    item.color && !colorOptions.some((option) => option.name === item.color)
      ? 'This colour is no longer available. Remove it and add it again with another colour.'
      : !item.color && colorOptions.length > 0
        ? 'This product now comes in colours. Remove it and add it again with the colour you want.'
        : null;
  const lineProblem = sizeProblem ?? colorProblem;
  const availability = productAvailability(source);
  const purchasable = availability.purchasable && lineProblem === null;
  const maxPurchasable = purchasable ? maxPurchasableQuantity(source, rules) : 0;
  const requested = roundQty(item.quantity);
  const unit = rules.unitShortLabel;
  const displayName = variantDisplayName(product.name, variant?.label, item.color);
  const base = { item, product, variant, displayName, rules, maxPurchasable, requestedQuantity: requested, unitPrice };

  const finish = (quantity: number, state: CartLineState, included: boolean, message: string | null): EvaluatedLine => ({
    ...base,
    quantity,
    lineTotal: lineAmount(unitPrice, quantity),
    deliveryCharge: lineDeliveryCharge(product.deliveryChargeType, product.deliveryCharge, quantity),
    state,
    included,
    message,
  });

  if (lineProblem) return finish(requested, 'UNAVAILABLE', false, lineProblem);
  if (!availability.purchasable) return finish(requested, 'UNAVAILABLE', false, variant && availability.code === 'OUT_OF_STOCK' ? 'This size is out of stock.' : availability.message);
  const problem = checkQuantity(requested, rules, source);
  if (!problem) return finish(requested, 'OK', true, null);
  if (problem.code === 'ABOVE_MAX' || problem.code === 'STOCK' || problem.code === 'STEP') {
    const limit = maxPurchasable === null ? requested : Math.min(requested, maxPurchasable);
    const adjusted = floorToGrid(limit, rules);
    if (adjusted !== null && adjusted > 0) {
      const reason =
        problem.code === 'STEP'
          ? `This product is now sold in steps of ${formatQtyWithUnit(rules.step, unit)}`
          : problem.code === 'ABOVE_MAX'
            ? `The maximum per order is ${formatQtyWithUnit(rules.max ?? adjusted, unit)}`
            : `Only ${formatQtyWithUnit(adjusted, unit)} can be ordered right now`;
      return finish(adjusted, 'ADJUSTED', true, `${reason} - quantity changed from ${formatQtyWithUnit(requested, unit)} to ${formatQtyWithUnit(adjusted, unit)}.`);
    }
    return finish(requested, 'UNAVAILABLE', false, variant ? 'This size is out of stock.' : 'This product is out of stock.');
  }
  return finish(requested, 'INVALID_QUANTITY', false, `${problem.message} Please update the quantity.`);
}

function exclude(line: EvaluatedLine, state: CartLineState, message: string): void {
  if (!line.included) return;
  line.included = false;
  line.state = state;
  line.message = message;
}

/**
 * Evaluates `items` (one user's cart) for a delivery location. Pure apart from formatting; pass the
 * rows loaded with {@link cartItemInclude}.
 */
export function evaluateItems(items: readonly CartItemRow[], location: DeliveryLocation | null): Omit<CartEvaluation, 'cartId' | 'updatedAt'> {
  const lines = items.map(evaluateLine);
  const bySupplier = new Map<string, EvaluatedLine[]>();
  for (const line of lines) {
    const list = bySupplier.get(line.product.supplierId) ?? [];
    list.push(line);
    bySupplier.set(line.product.supplierId, list);
  }

  const issues: CartIssueDTO[] = [];
  const groups: EvaluatedGroup[] = [];
  for (const groupLines of bySupplier.values()) {
    const supplier = (groupLines[0] as EvaluatedLine).product.supplier;
    const activeAreas = supplier.deliveryAreas.filter((row) => row.city.status === 'ACTIVE');
    const delivery = location ? quoteDelivery(supplier.businessName, activeAreas, location) : null;

    if (delivery && !delivery.available && groupLines.some((line) => line.included)) {
      for (const line of groupLines) exclude(line, 'NOT_DELIVERABLE', delivery.message);
      issues.push({ code: 'NOT_DELIVERABLE', severity: 'ERROR', message: delivery.message, supplierId: supplier.id });
    }
    let subtotal = groupLines.filter((line) => line.included).reduce((sum, line) => sum + line.lineTotal, 0);
    if (delivery?.available && delivery.minOrderAmount !== null && subtotal > 0 && subtotal < delivery.minOrderAmount) {
      const message = `${supplier.businessName} needs a minimum order of ${formatPKR(delivery.minOrderAmount)} to deliver to ${delivery.cityName}. Add ${formatPKR(delivery.minOrderAmount - subtotal)} more from this store.`;
      for (const line of groupLines) exclude(line, 'BELOW_MIN_ORDER', message);
      issues.push({ code: 'BELOW_MIN_ORDER', severity: 'ERROR', message, supplierId: supplier.id });
      subtotal = 0;
    }

    const included = groupLines.filter((line) => line.included);
    const usesAreaFee = included.some((line) => line.product.deliveryChargeType === ('SUPPLIER_AREA_FEE' satisfies DeliveryChargeType));
    const areaFee = delivery?.available && usesAreaFee ? (delivery.fee ?? 0) : 0;
    const lineCharges = included.reduce((sum, line) => sum + line.deliveryCharge, 0);
    const deliveryFee = location ? (included.length > 0 ? areaFee + lineCharges : 0) : null;
    // Lead time of what will be ordered (or, while nothing is orderable yet, of the whole group - for display).
    const leadTimeDays = (included.length > 0 ? included : groupLines).reduce((max, line) => Math.max(max, line.product.leadTimeDays), 0);
    groups.push({
      supplier,
      lines: groupLines,
      delivery,
      areaFee,
      subtotal,
      deliveryFee,
      total: subtotal + (deliveryFee ?? 0),
      etaDays: delivery?.available && delivery.etaDays !== null ? delivery.etaDays + leadTimeDays : null,
      leadTimeDays,
      included: included.length > 0,
    });
  }

  for (const line of lines) {
    if (line.state === 'ADJUSTED' && line.included && line.message) {
      issues.push({ code: 'ADJUSTED', severity: 'WARNING', message: `${line.displayName}: ${line.message}`, itemId: line.item.id, productId: line.product.id });
    }
    if ((line.state === 'UNAVAILABLE' || line.state === 'INVALID_QUANTITY') && line.message) {
      const code = line.state === 'UNAVAILABLE' && line.product.quoteOnly ? 'QUOTE_ONLY' : line.state;
      issues.push({ code, severity: 'ERROR', message: `${line.displayName}: ${line.message}`, itemId: line.item.id, productId: line.product.id });
    }
  }
  if (!location && lines.length > 0) {
    issues.push({ code: 'NO_DELIVERY_LOCATION', severity: 'WARNING', message: 'Add a delivery address to see delivery fees and availability.' });
  }

  const includedLines = lines.filter((line) => line.included);
  const subtotal = groups.reduce((sum, group) => sum + group.subtotal, 0);
  const deliveryTotal = location ? groups.reduce((sum, group) => sum + (group.deliveryFee ?? 0), 0) : null;
  return {
    location,
    groups,
    issues,
    totals: { itemCount: lines.length, includedItemCount: includedLines.length, subtotal, deliveryTotal, total: subtotal + (deliveryTotal ?? 0) },
    canCheckout: location !== null && includedLines.length > 0,
  };
}

/** Loads the user's cart items and evaluates them. */
export async function evaluateCart(db: Db, userId: string, location: DeliveryLocation | null): Promise<CartEvaluation> {
  const cart = await db.cart.findUnique({
    where: { userId },
    include: { items: { include: cartItemInclude, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
  });
  const evaluation = evaluateItems(cart?.items ?? [], location);
  return { cartId: cart?.id ?? null, updatedAt: cart?.updatedAt ?? null, ...evaluation };
}

// ---------------------------------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------------------------------

/** One cart line. */
export interface CartLineDTO {
  /** Cart item id (use it for PATCH / DELETE /cart/items/:id). */
  id: string;
  productId: string;
  product: ProductSummaryDTO;
  /** The chosen size (null for products without sizes). unitPrice is this size's price. */
  variantId: string | null;
  variant: { id: string; label: string; description: string | null } | null;
  /** The chosen colour (null for products without colours). It never changes unitPrice. */
  color: { name: string; hex: string | null } | null;
  /** "Bougainvillea · Medium · Pink" (product name when there is no size / colour). */
  displayName: string;
  /** Quantity used for totals / ordered at checkout (may be lower than requested, see state). */
  quantity: number;
  /** Quantity stored in the cart. */
  requestedQuantity: number;
  unitPrice: number;
  lineTotal: number;
  /** Per-line delivery charge (FIXED_PER_LINE / PER_UNIT products), else 0. */
  deliveryCharge: number;
  deliveryChargeType: DeliveryChargeType;
  quantityRules: QuantityRulesDTO;
  state: CartLineState;
  /** Counted in totals and ordered at checkout. */
  included: boolean;
  message: string | null;
}

/** Lines of one supplier. */
export interface CartGroupDTO {
  supplier: SupplierSummaryDTO;
  items: CartLineDTO[];
  delivery: DeliveryQuoteDTO | null;
  subtotal: number;
  /** null when no delivery location is known. */
  deliveryFee: number | null;
  total: number;
  /** Supplier ETA + longest product lead time (days), when known. */
  etaDays: number | null;
  canCheckout: boolean;
}

/** Where the cart is quoted for. */
export interface DeliverToDTO {
  source: 'ADDRESS' | 'CITY' | 'DEFAULT_ADDRESS' | 'PROFILE_CITY';
  addressId: string | null;
  label: string | null;
  cityId: string;
  cityName: string;
  areaId: string | null;
  areaName: string | null;
}

/** GET /api/v1/cart */
export interface CartDTO {
  id: string | null;
  deliverTo: DeliverToDTO | null;
  groups: CartGroupDTO[];
  issues: CartIssueDTO[];
  totals: CartEvaluation['totals'];
  canCheckout: boolean;
  updatedAt: string | null;
}

/** Maps an evaluated line to its DTO. */
export function toCartLineDTO(line: EvaluatedLine): CartLineDTO {
  return {
    id: line.item.id,
    productId: line.product.id,
    product: toProductSummaryDTO(line.product),
    variantId: line.item.variantId,
    variant: line.variant ? { id: line.variant.id, label: line.variant.label, description: line.variant.description } : null,
    color: line.item.color ? { name: line.item.color, hex: colorHexOf(line.item.color) } : null,
    displayName: line.displayName,
    quantity: line.quantity,
    requestedQuantity: line.requestedQuantity,
    unitPrice: line.unitPrice,
    lineTotal: line.lineTotal,
    deliveryCharge: line.included ? line.deliveryCharge : 0,
    deliveryChargeType: line.product.deliveryChargeType,
    quantityRules: toQuantityRulesDTO(line.rules, line.maxPurchasable),
    state: line.state,
    included: line.included,
    message: line.message,
  };
}

/** Maps an evaluated group to its DTO. */
export function toCartGroupDTO(group: EvaluatedGroup): CartGroupDTO {
  return {
    supplier: toSupplierSummaryDTO(group.supplier),
    items: group.lines.map(toCartLineDTO),
    delivery: group.delivery,
    subtotal: group.subtotal,
    deliveryFee: group.deliveryFee,
    total: group.total,
    etaDays: group.etaDays,
    canCheckout: group.included,
  };
}

/** Maps an evaluation to the cart DTO. */
export function toCartDTO(evaluation: CartEvaluation, deliverTo: DeliverToDTO | null): CartDTO {
  return {
    id: evaluation.cartId,
    deliverTo,
    groups: evaluation.groups.map(toCartGroupDTO),
    issues: evaluation.issues,
    totals: evaluation.totals,
    canCheckout: evaluation.canCheckout,
    updatedAt: evaluation.updatedAt?.toISOString() ?? null,
  };
}
