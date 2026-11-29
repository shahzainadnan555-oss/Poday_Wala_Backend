/**
 * Payment state machine - the ONE place where provider results change payments (ARCHITECTURE.md §7 step 3).
 *
 * applyProviderResult(paymentId, result) runs in ONE database transaction:
 *   1. advisory lock on (purpose, referenceId) + SELECT … FOR UPDATE on the payment row;
 *   2. dedupe through PaymentEvent.dedupeKey (INSERT … ON CONFLICT DO NOTHING);
 *   3. verification: only `verified` results act; a success must report the exact amount (paisa), currency PKR,
 *      our reference and a digital instrument - cash/OTC reports are rejected and flagged;
 *   4. transitions PENDING/PROCESSING → SUCCESSFUL | FAILED | EXPIRED exactly once, calling the purpose handler
 *      (onSucceeded / onFailed) in the same transaction, recording the discount redemption and creating the
 *      invoice on success;
 *   5. late success (after EXPIRED/FAILED) or a second success for an already-paid reference is applied only when
 *      the purpose still expects exactly that payment; otherwise the money is booked as unapplied
 *      (Dr GATEWAY_CLEARING / Cr CUSTOMER_REFUNDS), a refund request is opened and finance is notified.
 *      Money is never silently dropped.
 * Notifications run after commit. A purpose-handler failure rolls everything back; the failure is then recorded
 * (PaymentEvent + review flag) and the payment stays pending so the next inquiry retries.
 */
import { Prisma, prisma, type Payment, type PaymentStatus, type Tx } from '../../lib/db';
import { logger } from '../../lib/logger';
import { generateRef } from '../../lib/refs';
import { createInvoiceForPayment } from '../finance/invoices';
import { postLedgerTransaction } from '../finance/ledger';
import { recordDiscountRedemption } from '../promotions/discounts';
import { lockPayment, lockPaymentReference, mergeMeta, metaJson, readMeta, type PaymentMetadata } from './meta';
import { notifyPaymentFailed, notifyPaymentFlagged, notifyPaymentSucceeded } from './notifications';
import { adapterForPayment } from './providers';
import { getPaymentPurposeHandler, resolvePayable } from './registry';
import { sanitizeProviderPayload } from './sanitize';
import type { PaymentProvider, ProviderResult } from './types';
import { errorMessage } from './util';

/** What applyProviderResult did. */
export interface ApplyOutcome {
  changed: boolean;
  status: PaymentStatus;
  /** The same provider event was already processed. */
  duplicateEvent?: boolean;
  /** Review reason when the report was rejected or the payment flagged. */
  flagged?: string | null;
  /** The purpose handler threw; everything was rolled back (retried by the next inquiry). */
  handlerFailed?: boolean;
}

/** Statuses from which a provider result may still move the payment. */
export const OPEN_STATUSES: ReadonlySet<PaymentStatus> = new Set<PaymentStatus>(['PENDING', 'PROCESSING']);
/** Statuses that mean the money was received. */
const RECEIVED_STATUSES: ReadonlySet<PaymentStatus> = new Set<PaymentStatus>(['SUCCESSFUL', 'PARTIALLY_REFUNDED', 'REFUNDED']);
/** Review reasons of reports we rejected. */
const REJECTION_REASONS: ReadonlySet<string> = new Set(['AMOUNT_MISMATCH', 'CURRENCY_MISMATCH', 'REFERENCE_MISMATCH', 'INSTRUMENT_MISMATCH', 'CASH_METHOD_REJECTED']);

class HandlerFailure extends Error {
  constructor(readonly original: unknown) {
    super(`Purpose handler failed: ${errorMessage(original)}`);
    this.name = 'HandlerFailure';
  }
}

type PostCommit = () => Promise<void>;

const MESSAGES = {
  mismatch: "We couldn't verify this payment, so it wasn't applied. Our finance team has been notified and will refund any money taken.",
  cash: 'Only digital payments are accepted on Poday Wala. Our finance team will review this payment and refund any money taken.',
  unapplied: 'We received a payment for an item that was already paid or is no longer available. It will be refunded to you after a quick check.',
} as const;

async function recordEvent(tx: Tx, payment: Payment, result: ProviderResult): Promise<{ id: string } | null> {
  const data: Prisma.PaymentEventCreateManyInput = {
    paymentId: payment.id,
    provider: payment.provider,
    kind: result.event.kind,
    payload: sanitizeProviderPayload(result.event.payload),
    signatureValid: result.event.signatureValid ?? null,
    processed: false,
    dedupeKey: result.event.dedupeKey ?? null,
    ip: result.event.ip ?? null,
  };
  if (!data.dedupeKey) return tx.paymentEvent.create({ data, select: { id: true } });
  const inserted = await tx.paymentEvent.createMany({ data: [data], skipDuplicates: true });
  if (inserted.count === 0) return null;
  return tx.paymentEvent.findUniqueOrThrow({ where: { dedupeKey: data.dedupeKey }, select: { id: true } });
}

/** Which check a success report fails (null = all good). */
export function successReportProblem(payment: Pick<Payment, 'amount' | 'ref' | 'providerRef'>, result: ProviderResult): string | null {
  if (result.cash) return 'CASH_METHOD_REJECTED';
  if (result.amountMinor === null || result.amountMinor === undefined) return 'AMOUNT_NOT_REPORTED';
  if (result.amountMinor !== payment.amount * 100) return 'AMOUNT_MISMATCH';
  if ((result.currency ?? '').toUpperCase() !== 'PKR') return 'CURRENCY_MISMATCH';
  if (result.reportedRef && result.reportedRef !== (payment.providerRef ?? payment.ref) && result.reportedRef !== payment.ref) return 'REFERENCE_MISMATCH';
  if (result.instrumentRejected) return 'INSTRUMENT_MISMATCH';
  return null;
}

function providerColumns(payment: Payment, result: ProviderResult): Prisma.PaymentUpdateInput {
  return {
    providerTxnId: result.providerTxnId ?? payment.providerTxnId,
    providerResponseCode: result.responseCode ?? payment.providerResponseCode,
    providerResponseMessage: result.responseMessage ? result.responseMessage.slice(0, 500) : payment.providerResponseMessage,
  };
}

function metaWith(payment: Payment, result: ProviderResult, extra: Partial<PaymentMetadata> = {}): PaymentMetadata {
  const patch: Partial<PaymentMetadata> = { ...extra };
  if (result.metadata && Object.keys(result.metadata).length) patch[payment.provider] = result.metadata;
  return mergeMeta(readMeta(payment), patch);
}

/** True when the purpose still expects exactly this payment (used for late / second successes). */
async function stillPayable(payment: Payment): Promise<boolean> {
  try {
    const payable = await resolvePayable(payment.purpose, { referenceId: payment.referenceId, userId: payment.payerUserId });
    const expected = readMeta(payment).payableAmount ?? payment.amount;
    return payable.amount === expected;
  } catch {
    return false;
  }
}

async function callHandler(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    throw new HandlerFailure(error);
  }
}

/** Successful payment applied to its purpose (handler + discount + invoice). */
async function applySucceeded(tx: Tx, payment: Payment, result: ProviderResult, late: boolean, post: PostCommit[]): Promise<Payment> {
  const flagReason = late ? 'LATE_SUCCESS_APPLIED' : result.unexpectedInstrument ? 'UNEXPECTED_INSTRUMENT' : null;
  const clearsHandlerFlag = payment.reviewReason === 'HANDLER_FAILED';
  const updated = await tx.payment.update({
    where: { id: payment.id },
    data: {
      ...providerColumns(payment, result),
      status: 'SUCCESSFUL',
      paidAt: result.paidAt ?? new Date(),
      failedAt: null,
      failureCode: null,
      failureMessage: null,
      gatewayFee: result.gatewayFee ?? payment.gatewayFee,
      nextAction: { type: 'NONE' },
      nextInquiryAt: null,
      reviewRequired: flagReason !== null || (payment.reviewRequired && !clearsHandlerFlag),
      reviewReason: flagReason ?? (clearsHandlerFlag ? null : payment.reviewReason),
      metadata: metaJson(
        metaWith(payment, result, {
          lateSuccess: late || undefined,
          lastAttemptFailure: undefined,
          wallet: readMeta(payment).wallet ? { ...readMeta(payment).wallet!, enc: undefined } : undefined,
          ...(flagReason ? { review: { reason: flagReason, instrument: result.instrument ?? null, at: new Date().toISOString() } } : {}),
        }),
      ),
    },
  });
  await callHandler(() => getPaymentPurposeHandler(updated.purpose).onSucceeded(tx, updated));
  const discount = readMeta(updated).discount;
  if (discount?.codeId && discount.amount > 0) {
    await recordDiscountRedemption(tx, { codeId: discount.codeId, userId: updated.payerUserId, amount: discount.amount, paymentId: updated.id });
  }
  const invoice = await createInvoiceForPayment(tx, updated);
  post.push(() => notifyPaymentSucceeded(updated, { invoiceId: invoice.id }));
  if (flagReason) post.push(() => notifyPaymentFlagged(updated, flagReason, null));
  return updated;
}

/** Money received but not applied: booked as owed to the customer, refund requested, finance notified. */
async function applyUnapplied(tx: Tx, payment: Payment, result: ProviderResult, reason: 'DUPLICATE_PAYMENT' | 'LATE_SUCCESS_UNAPPLIED', post: PostCommit[]): Promise<Payment> {
  const updated = await tx.payment.update({
    where: { id: payment.id },
    data: {
      ...providerColumns(payment, result),
      status: 'SUCCESSFUL',
      paidAt: result.paidAt ?? new Date(),
      gatewayFee: result.gatewayFee ?? payment.gatewayFee,
      nextAction: { type: 'NONE' },
      nextInquiryAt: null,
      reviewRequired: true,
      reviewReason: reason,
      metadata: metaJson(metaWith(payment, result, { unapplied: true, review: { reason, previousStatus: payment.status, at: new Date().toISOString() } })),
    },
  });
  await postLedgerTransaction(tx, {
    type: 'PAYMENT_CAPTURE',
    paymentId: updated.id,
    description: `Unapplied payment ${updated.ref} (${reason.replace(/_/g, ' ').toLowerCase()}) - owed back to the customer`,
    entries: [
      { account: 'GATEWAY_CLEARING', debit: updated.amount },
      { account: 'CUSTOMER_REFUNDS', credit: updated.amount },
    ],
  });
  await tx.refund.create({
    data: {
      ref: generateRef('RFD'),
      paymentId: updated.id,
      amount: updated.amount,
      reason: reason === 'DUPLICATE_PAYMENT' ? 'Automatic: duplicate payment for an item that was already paid' : 'Automatic: payment confirmed after the item was no longer payable',
      status: 'REQUESTED',
      requestedByUserId: updated.payerUserId,
    },
  });
  post.push(() => notifyPaymentFlagged(updated, reason, MESSAGES.unapplied));
  return updated;
}

/** A report we must not accept (cash/OTC, amount/currency/reference mismatch): never success, flag finance. */
async function rejectReport(tx: Tx, payment: Payment, result: ProviderResult, reason: string, post: PostCommit[]): Promise<Payment> {
  const cash = reason === 'CASH_METHOD_REJECTED';
  const review = {
    reason,
    reported: { amountMinor: result.amountMinor ?? null, currency: result.currency ?? null, ref: result.reportedRef ?? null, instrument: result.instrument ?? null },
    at: new Date().toISOString(),
  };
  if (OPEN_STATUSES.has(payment.status)) {
    const updated = await tx.payment.update({
      where: { id: payment.id },
      data: {
        ...providerColumns(payment, result),
        status: 'FAILED',
        failedAt: new Date(),
        failureCode: cash ? 'CASH_METHOD_REJECTED' : 'VERIFICATION_MISMATCH',
        failureMessage: cash ? MESSAGES.cash : MESSAGES.mismatch,
        nextAction: { type: 'NONE' },
        nextInquiryAt: null,
        reviewRequired: true,
        reviewReason: reason,
        metadata: metaJson(metaWith(payment, result, { review })),
      },
    });
    await callHandler(async () => getPaymentPurposeHandler(updated.purpose).onFailed?.(tx, updated));
    post.push(() => notifyPaymentFlagged(updated, reason, cash ? MESSAGES.cash : MESSAGES.mismatch));
    return updated;
  }
  const alreadyFlagged = payment.reviewRequired;
  const updated = await tx.payment.update({
    where: { id: payment.id },
    data: { reviewRequired: true, reviewReason: payment.reviewReason ?? reason, metadata: metaJson(metaWith(payment, result, { review })) },
  });
  if (!alreadyFlagged) post.push(() => notifyPaymentFlagged(updated, reason, null));
  return updated;
}

async function applyClosed(tx: Tx, payment: Payment, result: ProviderResult, status: 'FAILED' | 'EXPIRED', post: PostCommit[], extra: Partial<Prisma.PaymentUpdateInput> = {}): Promise<Payment> {
  const failureCode = result.failureCode ?? (result.status === 'CANCELLED' ? 'CANCELLED_BY_USER' : status === 'EXPIRED' ? 'PAYMENT_EXPIRED' : 'PROVIDER_DECLINED');
  const failureMessage =
    result.failureMessage ?? (failureCode === 'CANCELLED_BY_USER' ? 'The payment was cancelled.' : status === 'EXPIRED' ? 'This payment request expired. Please try again.' : 'The payment was declined. Please try again or choose another method.');
  const updated = await tx.payment.update({
    where: { id: payment.id },
    data: {
      ...providerColumns(payment, result),
      status,
      failedAt: new Date(),
      failureCode,
      failureMessage,
      nextAction: { type: 'NONE' },
      nextInquiryAt: null,
      metadata: metaJson(metaWith(payment, result, { wallet: readMeta(payment).wallet ? { ...readMeta(payment).wallet!, enc: undefined } : undefined })),
      ...extra,
    },
  });
  await callHandler(async () => getPaymentPurposeHandler(updated.purpose).onFailed?.(tx, updated));
  post.push(() => notifyPaymentFailed(updated));
  return updated;
}

async function decide(tx: Tx, payment: Payment, result: ProviderResult, adapter: PaymentProvider | null, post: PostCommit[]): Promise<{ payment: Payment; changed: boolean; flagged: string | null; note: string | null }> {
  const keep = (note: string | null = null) => ({ payment, changed: false, flagged: null, note });

  if (result.cash) {
    const updated = await rejectReport(tx, payment, result, 'CASH_METHOD_REJECTED', post);
    return { payment: updated, changed: true, flagged: 'CASH_METHOD_REJECTED', note: 'CASH_METHOD_REJECTED' };
  }

  switch (result.status) {
    case 'SUCCEEDED': {
      // A payment we rejected (mismatch / cash report) stays with finance: later reports are never auto-applied.
      if (payment.status === 'FAILED' && payment.reviewRequired && payment.reviewReason && REJECTION_REASONS.has(payment.reviewReason)) return keep('UNDER_REVIEW');
      const problem = successReportProblem(payment, result);
      if (problem === 'AMOUNT_NOT_REPORTED') return keep(problem);
      if (problem) {
        if (RECEIVED_STATUSES.has(payment.status)) return keep(`IGNORED_${problem}`);
        const updated = await rejectReport(tx, payment, result, problem, post);
        return { payment: updated, changed: true, flagged: problem, note: problem };
      }
      if (RECEIVED_STATUSES.has(payment.status)) return keep('ALREADY_SUCCESSFUL');
      const late = !OPEN_STATUSES.has(payment.status);
      const others = (
        await tx.payment.findMany({
          where: { purpose: payment.purpose, referenceId: payment.referenceId, id: { not: payment.id }, status: { in: ['SUCCESSFUL', 'PARTIALLY_REFUNDED'] } },
          select: { metadata: true },
        })
      ).filter((other) => !readMeta(other).unapplied);
      if ((late || others.length > 0) && !(await stillPayable(payment))) {
        const reason = others.length > 0 ? 'DUPLICATE_PAYMENT' : 'LATE_SUCCESS_UNAPPLIED';
        const updated = await applyUnapplied(tx, payment, result, reason, post);
        return { payment: updated, changed: true, flagged: reason, note: reason };
      }
      const updated = await applySucceeded(tx, payment, result, late, post);
      return { payment: updated, changed: true, flagged: late ? 'LATE_SUCCESS_APPLIED' : result.unexpectedInstrument ? 'UNEXPECTED_INSTRUMENT' : null, note: null };
    }
    case 'FAILED':
    case 'CANCELLED':
    case 'EXPIRED': {
      if (!OPEN_STATUSES.has(payment.status)) return keep('ALREADY_CLOSED');
      const updated = await applyClosed(tx, payment, result, result.status === 'EXPIRED' ? 'EXPIRED' : 'FAILED', post);
      return { payment: updated, changed: true, flagged: null, note: null };
    }
    case 'REVERSED': {
      if (OPEN_STATUSES.has(payment.status)) {
        const updated = await applyClosed(tx, payment, { ...result, failureCode: 'REVERSED', failureMessage: 'The payment was reversed by the provider.' }, 'FAILED', post, {
          reviewRequired: true,
          reviewReason: 'EXTERNAL_REVERSAL',
        });
        post.push(() => notifyPaymentFlagged(updated, 'EXTERNAL_REVERSAL', null));
        return { payment: updated, changed: true, flagged: 'EXTERNAL_REVERSAL', note: null };
      }
      if (RECEIVED_STATUSES.has(payment.status)) {
        const refunded = await tx.refund.aggregate({ where: { paymentId: payment.id, status: 'COMPLETED' }, _sum: { amount: true } });
        if ((refunded._sum.amount ?? 0) >= payment.amount) return keep('REVERSAL_MATCHES_REFUNDS');
        if (payment.reviewReason === 'EXTERNAL_REVERSAL') return keep('ALREADY_FLAGGED');
        const updated = await tx.payment.update({
          where: { id: payment.id },
          data: { reviewRequired: true, reviewReason: 'EXTERNAL_REVERSAL', metadata: metaJson(metaWith(payment, result, { review: { reason: 'EXTERNAL_REVERSAL', at: new Date().toISOString() } })) },
        });
        post.push(() => notifyPaymentFlagged(updated, 'EXTERNAL_REVERSAL', null));
        return { payment: updated, changed: true, flagged: 'EXTERNAL_REVERSAL', note: null };
      }
      return keep('IGNORED');
    }
    case 'PROCESSING': {
      if (!OPEN_STATUSES.has(payment.status)) return keep('IGNORED');
      const updated = await tx.payment.update({
        where: { id: payment.id },
        data: {
          ...providerColumns(payment, result),
          status: 'PROCESSING',
          metadata: metaJson(metaWith(payment, result)),
          nextInquiryAt: adapter && !result.terminal ? adapter.nextInquiryAt({ ...payment, status: 'PROCESSING' }, new Date()) : payment.nextInquiryAt,
        },
      });
      return { payment: updated, changed: payment.status !== 'PROCESSING', flagged: null, note: null };
    }
    case 'PENDING':
    case 'UNKNOWN':
    default: {
      if (!OPEN_STATUSES.has(payment.status)) return keep('IGNORED');
      const updated = await tx.payment.update({ where: { id: payment.id }, data: { ...providerColumns(payment, result), metadata: metaJson(metaWith(payment, result)) } });
      return { payment: updated, changed: false, flagged: null, note: result.status === 'UNKNOWN' ? 'UNKNOWN' : null };
    }
  }
}

async function recordHandlerFailure(paymentId: string, result: ProviderResult, error: unknown): Promise<PaymentStatus> {
  logger.error({ err: error, paymentId }, 'Payment purpose handler failed; the payment stays open and will be retried');
  const outcome = await prisma.$transaction(async (tx) => {
    const payment = await lockPayment(tx, paymentId);
    await tx.paymentEvent.create({
      data: {
        paymentId,
        provider: payment.provider,
        kind: result.event.kind,
        payload: sanitizeProviderPayload(result.event.payload),
        signatureValid: result.event.signatureValid ?? null,
        processed: false,
        processingError: `HANDLER_FAILED: ${errorMessage(error)}`.slice(0, 500),
        ip: result.event.ip ?? null,
      },
    });
    const firstTime = !payment.reviewRequired;
    const updated = await tx.payment.update({
      where: { id: paymentId },
      data: { reviewRequired: true, reviewReason: payment.reviewReason ?? 'HANDLER_FAILED', nextInquiryAt: new Date(Date.now() + 2 * 60_000) },
    });
    return { updated, firstTime };
  });
  if (outcome.firstTime) await notifyPaymentFlagged(outcome.updated, 'HANDLER_FAILED', null).catch(() => undefined);
  return outcome.updated.status;
}

/**
 * Applies a normalized provider result to a payment. Safe to call concurrently and repeatedly (row lock +
 * dedupe + transitions only from PENDING/PROCESSING). Never throws for business outcomes.
 */
export async function applyProviderResult(paymentId: string, result: ProviderResult, adapterOverride?: PaymentProvider | null): Promise<ApplyOutcome> {
  const head = await prisma.payment.findUnique({ where: { id: paymentId }, select: { purpose: true, referenceId: true, method: true, provider: true, isSimulated: true } });
  if (!head) throw new Error(`Payment ${paymentId} not found`);
  const adapter = adapterOverride === undefined ? adapterForPayment(head) : adapterOverride;
  let post: PostCommit[] = [];
  try {
    const outcome = await prisma.$transaction(
      async (tx): Promise<ApplyOutcome> => {
        post = [];
        await lockPaymentReference(tx, head.purpose, head.referenceId);
        const payment = await lockPayment(tx, paymentId);
        const event = await recordEvent(tx, payment, result);
        if (!event) return { changed: false, status: payment.status, duplicateEvent: true };
        if (!result.verified) {
          await tx.paymentEvent.update({ where: { id: event.id }, data: { processed: false, processingError: 'UNVERIFIED' } });
          return { changed: false, status: payment.status };
        }
        const decision = await decide(tx, payment, result, adapter, post);
        await tx.paymentEvent.update({
          where: { id: event.id },
          data: { processed: true, processingError: decision.note && decision.note !== 'UNKNOWN' ? decision.note : null },
        });
        return { changed: decision.changed, status: decision.payment.status, flagged: decision.flagged };
      },
      { timeout: 30_000, maxWait: 15_000 },
    );
    for (const run of post) await run().catch((error: unknown) => logger.error({ err: error, paymentId }, 'Post-commit payment action failed'));
    return outcome;
  } catch (error) {
    if (error instanceof HandlerFailure) {
      const status = await recordHandlerFailure(paymentId, result, error.original);
      return { changed: false, status, handlerFailed: true };
    }
    throw error;
  }
}

/**
 * Our own transitions (payer cancellation, expiry): PENDING/PROCESSING → FAILED/EXPIRED + onFailed.
 * When the provider may still complete the payment, a late check is scheduled so a late success is caught.
 */
export async function closePaymentInternally(
  paymentId: string,
  input: { status: 'FAILED' | 'EXPIRED'; failureCode: string; failureMessage: string; actorUserId?: string | null },
): Promise<{ changed: boolean; payment: Payment }> {
  const head = await prisma.payment.findUnique({ where: { id: paymentId }, select: { purpose: true, referenceId: true, method: true, provider: true, isSimulated: true } });
  if (!head) throw new Error(`Payment ${paymentId} not found`);
  const adapter = adapterForPayment(head);
  let post: PostCommit[] = [];
  try {
    const outcome = await prisma.$transaction(
      async (tx) => {
        post = [];
        await lockPaymentReference(tx, head.purpose, head.referenceId);
        const payment = await lockPayment(tx, paymentId);
        if (!OPEN_STATUSES.has(payment.status)) return { changed: false, payment };
        const now = new Date();
        const updated = await applyClosed(
          tx,
          payment,
          { status: input.status === 'EXPIRED' ? 'EXPIRED' : 'FAILED', verified: true, failureCode: input.failureCode, failureMessage: input.failureMessage, event: { kind: 'INQUIRY', payload: {} } },
          input.status,
          post,
          { nextInquiryAt: adapter && adapter.canInquire(payment) ? adapter.lateCheckAt(payment, now) : null },
        );
        if (input.actorUserId) {
          await tx.auditLog.create({
            data: { actorUserId: input.actorUserId, action: 'payment.cancel', entityType: 'Payment', entityId: paymentId, before: { status: payment.status }, after: { status: updated.status, failureCode: input.failureCode } },
          });
        }
        return { changed: true, payment: updated };
      },
      { timeout: 30_000, maxWait: 15_000 },
    );
    for (const run of post) await run().catch((error: unknown) => logger.error({ err: error, paymentId }, 'Post-commit payment action failed'));
    return outcome;
  } catch (error) {
    if (error instanceof HandlerFailure) {
      logger.error({ err: error.original, paymentId }, 'onFailed handler failed while closing a payment');
      const payment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
      return { changed: false, payment };
    }
    throw error;
  }
}
