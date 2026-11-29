/**
 * Checkout - OWNER: COMMERCE.
 *
 *   previewCheckout()  POST /api/v1/orders/checkout/preview   (read-only)
 *   placeOrder()       POST /api/v1/orders/checkout           (+ Idempotency-Key, verified phone)
 *
 * Everything is computed on the server from the live cart (./../cart/engine.ts): per-supplier subtotal,
 * delivery (SupplierDeliveryArea of the address + product delivery charge rules), discount, totals and
 * commission snapshots (finance/commission.ts, resolved per line so product / category / supplier rules
 * all apply; Order.commissionRateBps stores the blended rate, Order.commissionAmount the exact amount).
 *
 * placeOrder runs in ONE transaction: claim the idempotency key → lock the cart row → evaluate → create
 * the OrderGroup (AWAITING_PAYMENT, expiresAt = now + orders.paymentWindowMinutes) and one Order per
 * supplier with item snapshots → reserve stock with conditional updates (409 OUT_OF_STOCK rolls
 * everything back) → remove the purchased cart lines → store the idempotent response.
 *
 * Discount codes (appliesTo ORDERS) are validated with the PAYMENTS promotions service
 * (promotions/discounts.ts evaluateDiscountCode) on the items subtotal, plus a COMMERCE check that unpaid
 * checkouts already holding the code count towards its per-user limit. The discount is platform-funded:
 * it is split over the orders (Order.discount) and suppliers are still paid on the full order value; the
 * redemption is recorded when the payment succeeds (./payment-handler.ts).
 */
import { audit } from '../../lib/audit';
import { isUniqueViolation, prisma, type Db, type Tx } from '../../lib/db';
import { AppError, badRequest, notFound } from '../../lib/errors';
import { allocateProportionally, applyBps, formatPKR } from '../../lib/money';
import { normalizePkMobile } from '../../lib/phone';
import { generateRef } from '../../lib/refs';
import { getSetting } from '../../lib/settings';
import { toCartLineDTO, type CartIssueDTO, type CartLineDTO, type CartLineState, type EvaluatedGroup, type EvaluatedLine, evaluateCart, type CartEvaluation } from '../cart/engine';
import { lockCart } from '../cart/service';
import { resolveCommissionRateBps } from '../finance/commission';
import { evaluateDiscountCode } from '../promotions/discounts';
import type { DeliveryLocation, DeliveryQuoteDTO } from '../suppliers/delivery';
import { toSupplierSummaryDTO, type SupplierSummaryDTO } from '../suppliers/dto';
import { tryReserveOrderStock } from '../suppliers/inventory';
import { addKarachiDays, karachiDayStart } from '../suppliers/time';
import { orderGroupInclude, toOrderGroupDTO, type AddressSnapshotDTO, type OrderGroupDTO } from './dto';
import { CHECKOUT_SCOPE, claimIdempotencyKey, storeIdempotentResponse, type IdempotencyContext } from './idempotency';
import type { CheckoutInput, CheckoutPreviewInput } from './schemas';

/** Default number of unpaid checkouts a customer may hold at once (setting orders.maxUnpaidCheckouts). */
export const DEFAULT_MAX_UNPAID_CHECKOUTS = 3;

const PAYMENT_NOTE = 'Pay securely on the next step with JazzCash, Easypaisa, Raast or a debit/credit card.';

/** Discount outcome shown on the preview. */
export interface DiscountDTO {
  code: string;
  status: 'APPLIED' | 'INVALID';
  /** Whole PKR taken off the order (0 when INVALID). */
  amount: number;
  /** User-safe, e.g. "Rs 500 off" or "This code has expired." */
  message: string;
}

/** A cart line left out of the order. */
export interface ExcludedItemDTO {
  itemId: string;
  productId: string;
  productName: string;
  /** The chosen size, e.g. "Medium" (null without sizes). */
  variantLabel: string | null;
  /** The chosen colour, e.g. "Pink" (null without colours). */
  color: string | null;
  /** "Bougainvillea · Medium · Pink" */
  displayName: string;
  state: CartLineState;
  message: string | null;
}

/** One supplier's part of the checkout. */
export interface CheckoutGroupDTO {
  supplier: SupplierSummaryDTO;
  items: CartLineDTO[];
  delivery: DeliveryQuoteDTO | null;
  subtotal: number;
  deliveryFee: number;
  discount: number;
  total: number;
  etaDays: number | null;
  estimatedDeliveryDate: string | null;
}

/** POST /api/v1/orders/checkout/preview */
export interface CheckoutPreviewDTO {
  address: AddressSnapshotDTO;
  groups: CheckoutGroupDTO[];
  excludedItems: ExcludedItemDTO[];
  issues: CartIssueDTO[];
  discount: DiscountDTO | null;
  totals: { itemCount: number; subtotal: number; deliveryTotal: number; discountTotal: number; total: number };
  /** Minutes the customer has to pay after placing the order (stock is held meanwhile). */
  paymentWindowMinutes: number;
  canCheckout: boolean;
  /** True when POST /checkout will answer PHONE_VERIFICATION_REQUIRED. */
  requiresPhoneVerification: boolean;
  paymentNote: string;
}

/** POST /api/v1/orders/checkout → 201 */
export interface CheckoutResultDTO {
  orderGroup: OrderGroupDTO;
  payment: { purpose: 'ORDER'; referenceId: string; amount: number; currency: 'PKR'; expiresAt: string | null };
  /** Cart lines that were not ordered (they stay in the cart). */
  excludedItems: ExcludedItemDTO[];
}

interface PlannedOrder {
  group: EvaluatedGroup;
  lines: EvaluatedLine[];
  lineRates: number[];
  subtotal: number;
  deliveryFee: number;
  gross: number;
  commissionAmount: number;
  commissionRateBps: number;
  discount: number;
  total: number;
  etaDays: number | null;
}

interface CheckoutPlan {
  addressId: string;
  discountCodeId: string | null;
  location: DeliveryLocation;
  snapshot: AddressSnapshotDTO;
  evaluation: CartEvaluation;
  orders: PlannedOrder[];
  subtotal: number;
  deliveryTotal: number;
  discountTotal: number;
  total: number;
  discount: DiscountDTO | null;
  excluded: ExcludedItemDTO[];
}

/** Loads and validates the delivery address (owned, in an ACTIVE city, valid contact phone). */
async function loadCheckoutAddress(db: Db, userId: string, addressId: string): Promise<{ location: DeliveryLocation; snapshot: AddressSnapshotDTO }> {
  const address = await db.address.findFirst({
    where: { id: addressId, userId },
    include: { city: { select: { id: true, name: true, status: true } }, area: { select: { id: true, name: true } } },
  });
  if (!address) throw notFound('Address not found. Please choose another delivery address.');
  if (address.city.status !== 'ACTIVE') {
    throw new AppError('CITY_NOT_SERVED', `Poday Wala does not deliver to ${address.city.name} yet. Choose an address in an active city.`, {
      statusCode: 400,
      details: { fields: { addressId: 'This city is not served yet.' } },
    });
  }
  const contactPhone = normalizePkMobile(address.contactPhone);
  if (!contactPhone) {
    throw badRequest('Update the contact phone of this address to a valid Pakistani mobile number.', { fields: { addressId: 'Invalid contact phone.' } });
  }
  return {
    location: { cityId: address.cityId, cityName: address.city.name, areaId: address.areaId, areaName: address.area?.name ?? null },
    snapshot: {
      addressId: address.id,
      label: address.label,
      contactName: address.contactName,
      contactPhone,
      line1: address.line1,
      line2: address.line2,
      areaId: address.areaId,
      areaName: address.area?.name ?? null,
      cityId: address.cityId,
      cityName: address.city.name,
      postalCode: address.postalCode,
      lat: address.lat,
      lng: address.lng,
      notes: address.notes,
    },
  };
}

/**
 * Validates a discount code for an order subtotal (PAYMENTS promotions service) and counts this user's
 * unpaid checkouts already holding the code towards its per-user limit.
 */
async function resolveDiscount(db: Db, userId: string, code: string | undefined, subtotal: number, now: Date): Promise<{ dto: DiscountDTO | null; codeId: string | null }> {
  if (!code) return { dto: null, codeId: null };
  const result = await evaluateDiscountCode({ code, appliesTo: 'ORDERS', amount: subtotal, userId, now }, db);
  const invalid = (message: string) => ({ dto: { code: result.code ?? code, status: 'INVALID' as const, amount: 0, message }, codeId: null });
  if (!result.valid || !result.codeId) return invalid(result.message);
  const discountCode = await db.discountCode.findUnique({ where: { id: result.codeId }, select: { perUserLimit: true } });
  if (discountCode?.perUserLimit !== null && discountCode?.perUserLimit !== undefined) {
    const redeemed = await db.discountRedemption.count({ where: { codeId: result.codeId, userId } });
    const unpaid = await db.orderGroup.count({ where: { customerId: userId, discountCodeId: result.codeId, status: 'AWAITING_PAYMENT', expiresAt: { gt: now } } });
    if (redeemed + unpaid >= discountCode.perUserLimit) return invalid('You have already used this code.');
  }
  return { dto: { code: result.code ?? code, status: 'APPLIED', amount: result.discount, message: result.message }, codeId: result.codeId };
}

function estimatedDate(now: Date, etaDays: number | null): Date | null {
  return etaDays === null ? null : addKarachiDays(karachiDayStart(now), etaDays);
}

async function buildPlan(db: Db, userId: string, input: CheckoutPreviewInput, now: Date = new Date()): Promise<CheckoutPlan> {
  const { location, snapshot } = await loadCheckoutAddress(db, userId, input.addressId);
  const evaluation = await evaluateCart(db, userId, location);
  if (evaluation.totals.itemCount === 0) throw new AppError('CART_EMPTY', 'Your cart is empty.', { statusCode: 409 });

  const orders: PlannedOrder[] = [];
  for (const group of evaluation.groups) {
    if (!group.included) continue;
    const lines = group.lines.filter((line) => line.included);
    const lineRates: number[] = [];
    let commissionAmount = 0;
    for (const line of lines) {
      const rate = await resolveCommissionRateBps(
        {
          kind: 'PRODUCT',
          productId: line.product.id,
          supplierId: group.supplier.id,
          categoryId: line.product.categoryId,
          subcategoryId: line.product.subcategoryId,
          // A rule on a section (level 2) also applies to products in its sub-sections.
          subcategoryIds: line.product.subcategory?.parentId ? [line.product.subcategory.parentId] : undefined,
        },
        db,
      );
      lineRates.push(rate);
      commissionAmount += applyBps(line.lineTotal + line.deliveryCharge, rate);
    }
    const supplierRate = await resolveCommissionRateBps({ kind: 'PRODUCT', supplierId: group.supplier.id }, db);
    commissionAmount += applyBps(group.areaFee, supplierRate);
    const deliveryFee = group.deliveryFee ?? 0;
    const gross = group.subtotal + deliveryFee;
    orders.push({
      group,
      lines,
      lineRates,
      subtotal: group.subtotal,
      deliveryFee,
      gross,
      commissionAmount,
      commissionRateBps: gross > 0 ? Math.round((commissionAmount * 10_000) / gross) : supplierRate,
      discount: 0,
      total: gross,
      etaDays: group.etaDays,
    });
  }

  const subtotal = orders.reduce((sum, order) => sum + order.subtotal, 0);
  const deliveryTotal = orders.reduce((sum, order) => sum + order.deliveryFee, 0);
  const { dto: discount, codeId } = orders.length > 0 ? await resolveDiscount(db, userId, input.discountCode, subtotal, now) : { dto: null, codeId: null };
  const discountTotal = discount?.status === 'APPLIED' ? Math.max(0, Math.min(discount.amount, subtotal + deliveryTotal - 1)) : 0;
  if (discountTotal > 0 && orders.length > 0) {
    const parts = allocateProportionally(
      discountTotal,
      orders.map((order) => order.gross),
    );
    orders.forEach((order, index) => {
      order.discount = parts[index] ?? 0;
      order.total = order.gross - order.discount;
    });
  }
  const excluded: ExcludedItemDTO[] = evaluation.groups.flatMap((group) =>
    group.lines
      .filter((line) => !line.included)
      .map((line) => ({
        itemId: line.item.id,
        productId: line.product.id,
        productName: line.product.name,
        variantLabel: line.variant?.label ?? null,
        color: line.item.color,
        displayName: line.displayName,
        state: line.state,
        message: line.message,
      })),
  );
  return {
    addressId: input.addressId,
    discountCodeId: discountTotal > 0 ? codeId : null,
    location,
    snapshot,
    evaluation,
    orders,
    subtotal,
    deliveryTotal,
    discountTotal,
    total: subtotal + deliveryTotal - discountTotal,
    discount,
    excluded,
  };
}

/** POST /api/v1/orders/checkout/preview */
export async function previewCheckout(userId: string, input: CheckoutPreviewInput, phoneVerified: boolean, now: Date = new Date()): Promise<CheckoutPreviewDTO> {
  const plan = await buildPlan(prisma, userId, input, now);
  const paymentWindowMinutes = await getSetting('orders.paymentWindowMinutes');
  return {
    address: plan.snapshot,
    groups: plan.orders.map((order) => ({
      supplier: toSupplierSummaryDTO(order.group.supplier),
      items: order.lines.map(toCartLineDTO),
      delivery: order.group.delivery,
      subtotal: order.subtotal,
      deliveryFee: order.deliveryFee,
      discount: order.discount,
      total: order.total,
      etaDays: order.etaDays,
      estimatedDeliveryDate: estimatedDate(now, order.etaDays)?.toISOString() ?? null,
    })),
    excludedItems: plan.excluded,
    issues: plan.evaluation.issues,
    discount: plan.discount,
    totals: {
      itemCount: plan.orders.reduce((sum, order) => sum + order.lines.length, 0),
      subtotal: plan.subtotal,
      deliveryTotal: plan.deliveryTotal,
      discountTotal: plan.discountTotal,
      total: plan.total,
    },
    paymentWindowMinutes,
    canCheckout: plan.orders.length > 0,
    requiresPhoneVerification: !phoneVerified,
    paymentNote: PAYMENT_NOTE,
  };
}

function nothingToCheckout(plan: CheckoutPlan): AppError {
  const firstError = plan.evaluation.issues.find((issue) => issue.severity === 'ERROR');
  return new AppError('NOTHING_TO_CHECKOUT', firstError?.message ?? 'None of the items in your cart can be ordered right now.', {
    statusCode: 409,
    details: { issues: plan.evaluation.issues },
  });
}

async function createOrders(tx: Tx, userId: string, input: CheckoutInput, plan: CheckoutPlan, now: Date): Promise<string> {
  const windowMinutes = await getSetting('orders.paymentWindowMinutes');
  const expiresAt = new Date(now.getTime() + windowMinutes * 60_000);
  const group = await tx.orderGroup.create({
    data: {
      ref: generateRef('CHK'),
      customerId: userId,
      addressId: plan.addressId,
      addressSnapshot: { ...plan.snapshot },
      cityId: plan.location.cityId,
      subtotal: plan.subtotal,
      deliveryTotal: plan.deliveryTotal,
      discountTotal: plan.discountTotal,
      total: plan.total,
      discountCodeId: plan.discountCodeId,
      notes: input.notes ?? null,
      status: 'AWAITING_PAYMENT',
      expiresAt,
    },
  });
  for (const planned of plan.orders) {
    const order = await tx.order.create({
      data: {
        ref: generateRef('ORD'),
        groupId: group.id,
        supplierId: planned.group.supplier.id,
        customerId: userId,
        subtotal: planned.subtotal,
        deliveryFee: planned.deliveryFee,
        discount: planned.discount,
        total: planned.total,
        commissionRateBps: planned.commissionRateBps,
        commissionAmount: planned.commissionAmount,
        status: 'AWAITING_PAYMENT',
        estimatedDeliveryDate: estimatedDate(now, planned.etaDays),
        deliveryEtaDays: planned.etaDays,
        items: {
          create: planned.lines.map((line, index) => ({
            productId: line.product.id,
            productName: line.product.name,
            // Size snapshot: the order keeps the size name and price even if the product changes later.
            variantId: line.variant?.id ?? null,
            variantLabel: line.variant?.label ?? null,
            // Colour snapshot (never affects the price).
            color: line.item.color,
            unitLabel: line.product.unit.shortLabel,
            unitPrice: line.unitPrice,
            quantity: line.quantity,
            lineTotal: line.lineTotal,
            deliveryCharge: line.deliveryCharge,
            commissionRateBps: planned.lineRates[index] ?? null,
          })),
        },
        statusEvents: { create: { fromStatus: null, toStatus: 'AWAITING_PAYMENT', actorUserId: userId, note: 'Order placed - waiting for payment' } },
      },
    });
    const reserved = await tryReserveOrderStock(
      tx,
      order.id,
      planned.lines.map((line) => ({ productId: line.product.id, variantId: line.variant?.id ?? null, quantity: line.quantity })),
      userId,
    );
    if (!reserved.ok) {
      const line =
        planned.lines.find((candidate) => candidate.product.id === reserved.productId && (candidate.variant?.id ?? null) === (reserved.variantId ?? null)) ??
        planned.lines.find((candidate) => candidate.product.id === reserved.productId);
      const name = line?.displayName ?? 'An item';
      throw new AppError('OUT_OF_STOCK', `Sorry, ${name} just sold out or has less stock left. Please review your cart and try again.`, {
        statusCode: 409,
        details: { productId: reserved.productId, available: reserved.available },
      });
    }
  }
  await tx.cartItem.deleteMany({ where: { id: { in: plan.orders.flatMap((order) => order.lines.map((line) => line.item.id)) } } });
  return group.id;
}

/** POST /api/v1/orders/checkout - see module doc. Throws AppErrors (409 for cart/stock/state problems). */
export async function placeOrder(userId: string, input: CheckoutInput, idempotency: Omit<IdempotencyContext, 'scope' | 'userId'> | null): Promise<CheckoutResultDTO> {
  const ctx: IdempotencyContext | null = idempotency ? { ...idempotency, userId, scope: CHECKOUT_SCOPE } : null;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prisma.$transaction(
        async (tx) => {
          const now = new Date();
          if (ctx) await claimIdempotencyKey(tx, ctx, now);
          await lockCart(tx, userId);
          const plan = await buildPlan(tx, userId, input, now);
          if (plan.orders.length === 0) throw nothingToCheckout(plan);
          if (input.discountCode && plan.discount?.status !== 'APPLIED') {
            throw new AppError('DISCOUNT_INVALID', plan.discount?.message ?? 'This code is not valid.', {
              statusCode: 409,
              details: { fields: { discountCode: plan.discount?.message ?? 'This code is not valid.' } },
            });
          }
          if (input.expectedTotal !== undefined && input.expectedTotal !== plan.total) {
            throw new AppError('CHECKOUT_CHANGED', `Your order total changed to ${formatPKR(plan.total)}. Please review your order again.`, {
              statusCode: 409,
              details: { total: plan.total, expectedTotal: input.expectedTotal },
            });
          }
          const maxUnpaid = await getSetting('orders.maxUnpaidCheckouts', DEFAULT_MAX_UNPAID_CHECKOUTS);
          const unpaid = await tx.orderGroup.count({ where: { customerId: userId, status: 'AWAITING_PAYMENT', expiresAt: { gt: now } } });
          if (unpaid >= maxUnpaid) {
            throw new AppError('TOO_MANY_UNPAID_ORDERS', `You have ${unpaid} unpaid orders. Pay for or cancel one before placing a new order.`, { statusCode: 409 });
          }
          const groupId = await createOrders(tx, userId, input, plan, now);
          const group = await tx.orderGroup.findUniqueOrThrow({ where: { id: groupId }, include: orderGroupInclude });
          const result: CheckoutResultDTO = {
            orderGroup: toOrderGroupDTO(group, now),
            payment: { purpose: 'ORDER', referenceId: group.id, amount: group.total, currency: 'PKR', expiresAt: group.expiresAt?.toISOString() ?? null },
            excludedItems: plan.excluded,
          };
          await audit(
            {
              actorUserId: userId,
              action: 'orders.checkout',
              entityType: 'OrderGroup',
              entityId: group.id,
              after: { ref: group.ref, total: group.total, orders: group.orders.map((order) => ({ ref: order.ref, supplierId: order.supplierId, total: order.total })) },
            },
            tx,
          );
          if (ctx) await storeIdempotentResponse(tx, ctx, 201, result);
          return result;
        },
        { timeout: 20_000, maxWait: 10_000 },
      );
    } catch (error) {
      if (attempt < 3 && isUniqueViolation(error, 'ref')) continue;
      throw error;
    }
  }
}
