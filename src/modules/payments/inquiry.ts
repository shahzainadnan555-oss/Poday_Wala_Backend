/**
 * Status inquiries (the source of truth) and background wallet initiation.
 *
 * - inquireAndApply(): throttled per payment (Payment.lastInquiryAt, conditional update → never two concurrent
 *   inquiries for one payment), calls the adapter's server-to-server inquiry, applies the result through
 *   applyProviderResult() and schedules the next poll (Payment.nextInquiryAt).
 * - runWalletInitiation(): JazzCash / Easypaisa approval requests are long-running provider calls (held while the
 *   customer enters the PIN), so POST /payments only queues them. The claim is a conditional
 *   PENDING → PROCESSING transition, so a payment is sent to the provider at most once; the encrypted wallet
 *   details are deleted at claim time (data minimization) and never re-sent.
 */
import { decryptField, encryptField } from '../../lib/crypto';
import { prisma, type Payment } from '../../lib/db';
import { logger } from '../../lib/logger';
import { lockPayment, mergeMeta, metaJson, readMeta } from './meta';
import { adapterForPayment } from './providers';
import { sanitizeProviderPayload } from './sanitize';
import { applyProviderResult, OPEN_STATUSES, type ApplyOutcome } from './state';
import type { PaymentProvider, WalletInput } from './types';
import { errorMessage } from './util';

/** Why an inquiry is requested (logs only). */
export type InquiryReason = 'GET' | 'JOB' | 'CALLBACK' | 'SIMULATOR' | 'EXPIRY' | 'RETURN';

async function scheduleNext(paymentId: string, adapter: PaymentProvider, terminal: boolean): Promise<void> {
  const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!payment) return;
  const now = new Date();
  let next: Date | null;
  if (OPEN_STATUSES.has(payment.status)) next = adapter.nextInquiryAt(payment, now);
  else if ((payment.status === 'EXPIRED' || payment.status === 'FAILED') && !terminal && payment.nextInquiryAt) next = adapter.lateCheckAt(payment, now);
  else next = null;
  await prisma.payment.update({ where: { id: paymentId }, data: { nextInquiryAt: next } });
}

/**
 * Runs one provider status inquiry for a payment (if due / allowed) and applies the result.
 * Returns null when skipped (throttled, nothing to ask, provider unavailable).
 */
export async function inquireAndApply(paymentId: string, options: { reason: InquiryReason; force?: boolean } = { reason: 'JOB' }): Promise<ApplyOutcome | null> {
  const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
  if (!payment) return null;
  // Closed payments are re-checked while a late-check is scheduled, or when a provider message (forced) arrives:
  // a success reported after our expiry must never be lost.
  const lateCheck = (payment.status === 'EXPIRED' || payment.status === 'FAILED') && (payment.nextInquiryAt !== null || options.force === true);
  if (!OPEN_STATUSES.has(payment.status) && !lateCheck) return null;
  const adapter = adapterForPayment(payment);
  if (!adapter || !adapter.isConfigured() || !adapter.canInquire(payment)) return null;
  const now = new Date();
  const interval = options.force ? 0 : adapter.minInquiryIntervalMs;
  const claimed = await prisma.payment.updateMany({
    where: { id: paymentId, OR: [{ lastInquiryAt: null }, { lastInquiryAt: { lt: new Date(now.getTime() - interval) } }] },
    data: { lastInquiryAt: now, inquiryCount: { increment: 1 } },
  });
  if (claimed.count === 0) return null;
  try {
    const result = await adapter.inquire(payment);
    const outcome = await applyProviderResult(paymentId, result, adapter);
    await scheduleNext(paymentId, adapter, result.terminal === true);
    return outcome;
  } catch (error) {
    logger.error({ err: error, paymentId, reason: options.reason }, 'Payment status inquiry failed');
    await prisma.payment.update({ where: { id: paymentId }, data: { nextInquiryAt: new Date(Date.now() + 60_000) } }).catch(() => undefined);
    return null;
  }
}

/** Encrypts wallet details for the background initiation (bound to the payment id). */
export function sealWallet(paymentId: string, wallet: WalletInput): string {
  return encryptField(JSON.stringify({ m: wallet.mobileNumber, c: wallet.cnicLast6 ?? null }), `payment-wallet:${paymentId}`);
}

function unsealWallet(paymentId: string, sealed: string): WalletInput {
  const value = JSON.parse(decryptField(sealed, `payment-wallet:${paymentId}`)) as { m: string; c: string | null };
  return { mobileNumber: value.m, cnicLast6: value.c };
}

/** Sends a queued wallet approval request to the provider (at most once per payment). */
export async function runWalletInitiation(paymentId: string): Promise<void> {
  const claimed = await prisma.$transaction(async (tx) => {
    const payment = await lockPayment(tx, paymentId);
    const meta = readMeta(payment);
    if (payment.status !== 'PENDING' || meta.walletInit !== 'QUEUED' || !meta.wallet?.enc) return null;
    let wallet: WalletInput;
    try {
      wallet = unsealWallet(paymentId, meta.wallet.enc);
    } catch (error) {
      logger.error({ err: error, paymentId }, 'Could not decrypt queued wallet details');
      return null;
    }
    const now = new Date();
    const updated = await tx.payment.update({
      where: { id: paymentId },
      data: {
        status: 'PROCESSING',
        metadata: metaJson(mergeMeta(meta, { walletInit: 'SENT', walletSentAt: now.toISOString(), wallet: { ...meta.wallet, enc: undefined } })),
      },
    });
    return { payment: updated, wallet };
  });
  if (!claimed) return;
  const { payment, wallet } = claimed;
  const adapter = adapterForPayment(payment);
  if (!adapter?.runDeferredWallet) return;
  const payer = await prisma.user.findUnique({ where: { id: payment.payerUserId }, select: { id: true, email: true, emailVerifiedAt: true } });
  try {
    const results = await adapter.runDeferredWallet(payment, wallet, { id: payment.payerUserId, email: payer?.email ?? null, emailVerified: Boolean(payer?.emailVerifiedAt) });
    for (const result of results) await applyProviderResult(paymentId, result, adapter);
  } catch (error) {
    logger.error({ err: error, paymentId }, 'Wallet approval request failed; the payment will be confirmed by status inquiry');
    await prisma.paymentEvent
      .create({ data: { paymentId, provider: payment.provider, kind: 'INITIATE_RESPONSE', payload: sanitizeProviderPayload({ error: errorMessage(error) }), processed: false, processingError: 'INITIATE_ERROR' } })
      .catch(() => undefined);
  }
  await scheduleNext(paymentId, adapter, false);
}

const inFlightInitiations = new Map<string, Promise<void>>();

/** Fire-and-forget initiation right after POST /payments answered (the job retries queued ones). */
export function queueWalletInitiation(paymentId: string): void {
  const run = new Promise<void>((resolve) => setImmediate(resolve))
    .then(() => runWalletInitiation(paymentId))
    .catch((error: unknown) => logger.error({ err: error, paymentId }, 'Wallet initiation crashed'))
    .finally(() => inFlightInitiations.delete(paymentId));
  inFlightInitiations.set(paymentId, run);
}

/** Resolves when a queued background initiation of this process has finished (tests, graceful flows). */
export async function waitForWalletInitiation(paymentId: string): Promise<void> {
  await inFlightInitiations.get(paymentId);
}

/** True when a payment is waiting for its background wallet request. */
export function isWalletQueued(payment: Payment): boolean {
  return payment.status === 'PENDING' && readMeta(payment).walletInit === 'QUEUED';
}
