/**
 * Payment purpose registry - cross-module contract (ARCHITECTURE.md §5). OWNER: PAYMENTS.
 *
 * Each module that sells something registers the server-side source of truth for "what is being paid"
 * from its own `register.ts` (imported once by src/app.ts), at module top level:
 *
 *   registerPaymentPurpose('ORDER', {
 *     async resolvePayable({ referenceId, userId }) { ...; return { amount, description }; },
 *     async onSucceeded(tx, payment) { ...idempotent... },
 *     async onFailed(tx, payment) { ... },
 *     async onRefunded(tx, payment, refund) { ... },
 *   });
 *
 * Owners: ORDER → COMMERCE (orders/register.ts), BOOKING & MILESTONE → PROJECTS (projects/register.ts),
 * AI_PACKAGE → AI (ai/register.ts), SUBSCRIPTION & SPONSORED_LISTING → PAYMENTS (payments/register.ts).
 */
import { assertRupees } from '../../lib/money';
import { AppError } from '../../lib/errors';
import { PaymentPurpose, type Payment, type Refund, type Tx } from '../../lib/db';

/** What `resolvePayable` returns: the server-computed amount (whole PKR) and a description. */
export interface PayableResolution {
  amount: number;
  description: string;
  currency?: 'PKR';
  /**
   * Optional: may a discount code be applied at payment time? Default: only for items Poday Wala sells itself
   * (AI_PACKAGE, SUBSCRIPTION). Marketplace purposes apply codes when they create the payable (see
   * src/modules/promotions/discounts.ts) - return true only if your onSucceeded books Payment.amount
   * (which is then lower than the payable) correctly.
   */
  discountEligible?: boolean;
}

/** A purpose handler. All callbacks run inside the payment's database transaction and must be idempotent. */
export interface PaymentPurposeHandler {
  /** Server-side source of truth for what is being paid. Throw AppError if not payable by this user. */
  resolvePayable(ctx: { referenceId: string; userId: string }): Promise<PayableResolution>;
  /** Called once when the payment is verified SUCCESSFUL (idempotent). */
  onSucceeded(tx: Tx, payment: Payment): Promise<void>;
  /** Called when the payment FAILED / EXPIRED / was cancelled. */
  onFailed?(tx: Tx, payment: Payment): Promise<void>;
  /** Called when a refund on the payment completed. */
  onRefunded?(tx: Tx, payment: Payment, refund: Refund): Promise<void>;
}

const handlers = new Map<PaymentPurpose, PaymentPurposeHandler>();

/**
 * Registers the handler for a purpose. Registering a different handler for an already-registered purpose
 * throws (two modules must never own the same purpose); re-registering the same handler is a no-op.
 */
export function registerPaymentPurpose(purpose: PaymentPurpose, handler: PaymentPurposeHandler): void {
  if (!Object.values(PaymentPurpose).includes(purpose)) throw new Error(`Unknown payment purpose "${String(purpose)}"`);
  const existing = handlers.get(purpose);
  if (existing && existing !== handler) throw new Error(`Payment purpose ${purpose} is already registered`);
  handlers.set(purpose, handler);
}

/** Returns the handler for a purpose, or throws 503 PAYMENT_PURPOSE_UNAVAILABLE when none is registered. */
export function getPaymentPurposeHandler(purpose: PaymentPurpose): PaymentPurposeHandler {
  const handler = handlers.get(purpose);
  if (!handler) {
    throw new AppError('PAYMENT_PURPOSE_UNAVAILABLE', 'Payments for this item are not available yet. Please try again later.', {
      statusCode: 503,
      details: { purpose },
    });
  }
  return handler;
}

/** True when a handler is registered for `purpose`. */
export function isPaymentPurposeRegistered(purpose: PaymentPurpose): boolean {
  return handlers.has(purpose);
}

/** Purposes that currently have a handler. */
export function listRegisteredPaymentPurposes(): PaymentPurpose[] {
  return [...handlers.keys()];
}

/**
 * Calls the purpose handler and validates its answer: a positive whole-rupee amount in PKR and a
 * description. This is the ONLY way payment amounts are determined (never from the client).
 */
export async function resolvePayable(
  purpose: PaymentPurpose,
  ctx: { referenceId: string; userId: string },
): Promise<{ amount: number; description: string; currency: 'PKR'; discountEligible?: boolean }> {
  const result = await getPaymentPurposeHandler(purpose).resolvePayable(ctx);
  assertRupees(result.amount, `${purpose} payable amount`);
  if (result.amount <= 0) throw new AppError('NOTHING_TO_PAY', 'There is nothing to pay for this item.', { statusCode: 409 });
  if (result.currency !== undefined && result.currency !== 'PKR') throw new Error(`${purpose} handler returned a non-PKR currency`);
  const description = result.description?.trim();
  if (!description) throw new Error(`${purpose} handler returned an empty description`);
  return typeof result.discountEligible === 'boolean'
    ? { amount: result.amount, description, currency: 'PKR', discountEligible: result.discountEligible }
    : { amount: result.amount, description, currency: 'PKR' };
}

/** Removes a registration (tests only - e.g. to install a fake handler). */
export function unregisterPaymentPurposeForTests(purpose: PaymentPurpose): void {
  handlers.delete(purpose);
}
