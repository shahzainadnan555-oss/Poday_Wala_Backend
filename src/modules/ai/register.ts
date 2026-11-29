/**
 * AI_PACKAGE payment purpose handler + AI background job - OWNER: AI.
 *
 * Imported once by src/app.ts (side effects):
 *   - registerPaymentPurpose('AI_PACKAGE', …) (contract: src/modules/payments/registry.ts):
 *       resolvePayable: the AiPurchase (referenceId) must belong to the payer and be PENDING_PAYMENT, its
 *         package still active (and its per-user limit not reached); amount = the purchase's price snapshot.
 *       onSucceeded (inside the PAYMENTS transaction, idempotent by AiPurchase.paymentId): purchase
 *         COMPLETED, credits granted (AiCreditTxn PURCHASE), ledger PAYMENT_CAPTURE
 *         Dr GATEWAY_CLEARING / Cr PLATFORM_AI_REVENUE for the amount actually paid.
 *       onFailed: nothing - the purchase stays PENDING_PAYMENT so the customer can pay with another method.
 *       onRefunded: unused credits of the refunded share are removed (the ledger reversal is posted by PAYMENTS).
 *   - registerJob('ai.recoverStale', 60 s): fails + refunds stale work, re-queues unclaimed work.
 */
import { z } from 'zod';

import { prisma, type Payment, type Refund, type Tx } from '../../lib/db';
import { AppError, notFound } from '../../lib/errors';
import { registerJob } from '../../lib/jobs';
import { postLedgerTransaction } from '../finance/ledger';
import { registerPaymentPurpose, type PaymentPurposeHandler } from '../payments/registry';
import { clawBackRefundedCredits, completedPurchaseCount, completePaidPurchase } from './credits';
import { recoverStaleAiWork } from './pipeline';

const isUuid = (value: string) => z.uuid().safeParse(value).success;

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The AI_PACKAGE purpose handler (exported for tests). */
export const aiPackagePaymentHandler: PaymentPurposeHandler = {
  async resolvePayable({ referenceId, userId }) {
    if (!isUuid(referenceId)) throw notFound('This purchase was not found.');
    const purchase = await prisma.aiPurchase.findUnique({ where: { id: referenceId }, include: { aiPackage: true } });
    if (!purchase || purchase.userId !== userId) throw notFound('This purchase was not found.');
    if (purchase.status === 'COMPLETED') throw new AppError('ALREADY_PAID', 'This package has already been paid for.', { statusCode: 409 });
    if (purchase.status === 'FAILED') throw new AppError('PURCHASE_CLOSED', 'This purchase was closed. Please choose the package again.', { statusCode: 409 });
    const pkg = purchase.aiPackage;
    if (!pkg.active) throw new AppError('PACKAGE_UNAVAILABLE', 'This package is no longer available. Please choose another one.', { statusCode: 409 });
    if (purchase.price <= 0) throw new AppError('NOTHING_TO_PAY', 'This package is free - claim it from the AI designer.', { statusCode: 409 });
    if (pkg.perUserLimit !== null && (await completedPurchaseCount(prisma, userId, pkg.id)) >= pkg.perUserLimit) {
      throw new AppError('PURCHASE_LIMIT_REACHED', 'You have already bought this package the maximum number of times.', { statusCode: 409 });
    }
    const extras = [plural(pkg.generationCredits, 'design concept', 'design concepts'), plural(pkg.editCredits, 'edit', 'edits')];
    if (pkg.includesMaterialReport) extras.push('material & cost report');
    return { amount: purchase.price, description: `Poday Wala AI Garden Designer - ${pkg.name} (${extras.join(', ')})` };
  },

  async onSucceeded(tx: Tx, payment: Payment) {
    const applied = await completePaidPurchase(tx, payment.referenceId, payment);
    if (!applied) return;
    const purchase = await tx.aiPurchase.findUniqueOrThrow({ where: { id: payment.referenceId }, include: { aiPackage: { select: { name: true } } } });
    await postLedgerTransaction(tx, {
      type: 'PAYMENT_CAPTURE',
      paymentId: payment.id,
      description: `AI Garden Designer package "${purchase.aiPackage.name}" - payment ${payment.ref}`,
      occurredAt: payment.paidAt ?? new Date(),
      entries: [
        { account: 'GATEWAY_CLEARING', debit: payment.amount },
        { account: 'PLATFORM_AI_REVENUE', credit: payment.amount },
      ],
    });
  },

  async onFailed() {
    // The purchase stays PENDING_PAYMENT: the customer can retry with another method. No credits move.
  },

  async onRefunded(tx: Tx, payment: Payment, refund: Refund) {
    await clawBackRefundedCredits(tx, payment, refund);
  },
};

registerPaymentPurpose('AI_PACKAGE', aiPackagePaymentHandler);

registerJob('ai.recoverStale', 60_000, async ({ log }) => {
  const report = await recoverStaleAiWork();
  if (report.failedGenerations || report.failedSessions) log.info(report, 'Stale AI work failed and refunded');
});
