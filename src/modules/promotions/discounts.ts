/**
 * Discount codes - validation, computation and redemption. OWNER: PAYMENTS. Exported for COMMERCE / PROJECTS.
 *
 *   const result = await evaluateDiscountCode({ code, appliesTo: 'ORDERS', amount: subtotal, userId });
 *   // inside your checkout / payment transaction once money is confirmed:
 *   await recordDiscountRedemption(tx, { codeId, userId, amount: result.discount, orderGroupId });
 *
 * Rules: code active, inside its window, usage limit and per-user limit not reached (redemptions + the user's
 * in-flight payments using the code), minimum amount met; PERCENT values are basis points (1000 = 10%),
 * FIXED values whole PKR; capped by maxDiscount and so that at least Rs 1 remains to be paid digitally
 * (every payment goes through a provider - there is no zero-amount "payment").
 *
 * Payment-time codes (POST /api/v1/payments { discountCode }) are accepted only for items Poday Wala sells
 * itself (AI_PACKAGE, SUBSCRIPTION). Marketplace items (ORDER, BOOKING, MILESTONE) must apply codes when the
 * payable is created (checkout / booking) so the owning slice books the discount correctly.
 */
import { prisma, type Db, type DiscountAppliesTo, type DiscountCode, type PaymentPurpose, type Tx } from '../../lib/db';
import { applyBps } from '../../lib/money';
import { rupees } from '../payments/util';

/** Which discount scope a payment purpose belongs to. */
export const PURPOSE_DISCOUNT_SCOPE: Partial<Record<PaymentPurpose, DiscountAppliesTo>> = {
  ORDER: 'ORDERS',
  BOOKING: 'BOOKINGS',
  MILESTONE: 'BOOKINGS',
  AI_PACKAGE: 'AI_PACKAGES',
  SUBSCRIPTION: 'SUBSCRIPTIONS',
};

/** Purposes that accept a discount code at payment time by default. */
export const PAYMENT_TIME_DISCOUNT_PURPOSES: ReadonlySet<PaymentPurpose> = new Set<PaymentPurpose>(['AI_PACKAGE', 'SUBSCRIPTION']);

/** Result of {@link evaluateDiscountCode}. */
export interface DiscountEvaluation {
  valid: boolean;
  /** Whole PKR (0 when invalid). */
  discount: number;
  /** User-safe explanation. */
  message: string;
  code: string | null;
  codeId: string | null;
  /** amount - discount (when valid). */
  finalAmount: number | null;
  /** Machine-readable reason when invalid. */
  reason?: 'FORMAT' | 'NOT_FOUND' | 'SCOPE' | 'NOT_STARTED' | 'EXPIRED' | 'USAGE_LIMIT' | 'USER_LIMIT' | 'MIN_AMOUNT' | 'NO_DISCOUNT';
}

/** Normalizes a user-typed code ("  save10 " → "SAVE10"); null when malformed. */
export function normalizeDiscountCode(code: string): string | null {
  const value = code.trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9_-]{1,39}$/.test(value) ? value : null;
}

/** Discount (whole PKR) of a code on `amount`, before eligibility checks. */
export function computeDiscountAmount(code: Pick<DiscountCode, 'type' | 'value' | 'maxDiscount'>, amount: number): number {
  let discount = code.type === 'PERCENT' ? applyBps(amount, Math.min(Math.max(code.value, 0), 10_000)) : Math.max(code.value, 0);
  if (code.maxDiscount !== null && code.maxDiscount >= 0) discount = Math.min(discount, code.maxDiscount);
  return Math.max(0, Math.min(discount, amount - 1));
}

function invalid(reason: NonNullable<DiscountEvaluation['reason']>, message: string, code: string | null = null): DiscountEvaluation {
  return { valid: false, discount: 0, message, code, codeId: null, finalAmount: null, reason };
}

/** Validates a code for a user and amount. Never throws for user errors. */
export async function evaluateDiscountCode(
  input: { code: string; appliesTo: DiscountAppliesTo; amount: number; userId: string; now?: Date; excludePaymentId?: string },
  db: Db = prisma,
): Promise<DiscountEvaluation> {
  const normalized = normalizeDiscountCode(input.code);
  if (!normalized) return invalid('FORMAT', 'Enter a valid code.');
  const now = input.now ?? new Date();
  const code = await db.discountCode.findUnique({ where: { code: normalized } });
  if (!code || !code.active) return invalid('NOT_FOUND', 'This code is not valid.', normalized);
  if (code.appliesTo !== input.appliesTo) return invalid('SCOPE', "This code can't be used for this purchase.", normalized);
  if (code.startsAt && code.startsAt > now) return invalid('NOT_STARTED', "This code isn't active yet.", normalized);
  if (code.endsAt && code.endsAt <= now) return invalid('EXPIRED', 'This code has expired.', normalized);
  if (code.usageLimit !== null && code.usedCount >= code.usageLimit) return invalid('USAGE_LIMIT', 'This code has reached its usage limit.', normalized);
  if (code.perUserLimit !== null) {
    const [redeemed, inFlight] = await Promise.all([
      db.discountRedemption.count({ where: { codeId: code.id, userId: input.userId } }),
      db.payment.count({
        where: {
          payerUserId: input.userId,
          status: { in: ['PENDING', 'PROCESSING'] },
          expiresAt: { gt: now },
          metadata: { path: ['discount', 'codeId'], equals: code.id },
          ...(input.excludePaymentId ? { id: { not: input.excludePaymentId } } : {}),
        },
      }),
    ]);
    if (redeemed + inFlight >= code.perUserLimit) return invalid('USER_LIMIT', 'You have already used this code.', normalized);
  }
  if (code.minOrderAmount !== null && input.amount < code.minOrderAmount) {
    return invalid('MIN_AMOUNT', `This code needs a minimum of ${rupees(code.minOrderAmount)}.`, normalized);
  }
  const discount = computeDiscountAmount(code, input.amount);
  if (discount <= 0) return invalid('NO_DISCOUNT', "This code doesn't reduce this amount.", normalized);
  return { valid: true, discount, message: `${rupees(discount)} off`, code: normalized, codeId: code.id, finalAmount: input.amount - discount };
}

/** Records a redemption once money is confirmed (idempotent per payment / order group). Never fails a payment. */
export async function recordDiscountRedemption(
  tx: Tx,
  input: { codeId: string; userId: string; amount: number; paymentId?: string | null; orderGroupId?: string | null },
): Promise<void> {
  if (input.paymentId || input.orderGroupId) {
    const existing = await tx.discountRedemption.findFirst({
      where: { codeId: input.codeId, ...(input.paymentId ? { paymentId: input.paymentId } : { orderGroupId: input.orderGroupId ?? undefined }) },
      select: { id: true },
    });
    if (existing) return;
  }
  await tx.discountRedemption.create({
    data: { codeId: input.codeId, userId: input.userId, amount: input.amount, paymentId: input.paymentId ?? null, orderGroupId: input.orderGroupId ?? null },
  });
  await tx.discountCode.update({ where: { id: input.codeId }, data: { usedCount: { increment: 1 } } });
}
