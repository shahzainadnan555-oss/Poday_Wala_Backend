/**
 * Refunds service - OWNER: PAYMENTS. Exported for ADMIN / COMMERCE / PROJECTS (support & disputes).
 *
 *   requestRefund({ paymentId, amount, reason, requestedByUserId, complaintId? }): Promise<Refund>
 *       Opens a REQUESTED refund. amount = whole PKR ≥ 1 and ≤ the refundable remainder
 *       (payment.amount - refundedAmount - refunds still REQUESTED/APPROVED/PROCESSING). Payment must be
 *       SUCCESSFUL or PARTIALLY_REFUNDED. Finance admins are notified.
 *   approveRefund(refundId, adminUserId): Promise<Refund>
 *       REQUESTED → PROCESSING → provider refund API when the adapter supports it (Safepay card ≤ 90 days,
 *       JazzCash with merchant MPIN) → COMPLETED; otherwise (Easypaisa, Raast, older card payments, provider
 *       refusals) → APPROVED with isManual = true, waiting for a bank-side refund by finance staff.
 *   completeManualRefund(refundId, adminUserId, reference): Promise<Refund>
 *       Records a bank-side (manual) refund done outside the app (APPROVED/PROCESSING → COMPLETED).
 *   rejectRefund(refundId, adminUserId, reason): Promise<Refund>
 *       REQUESTED/APPROVED (manual, not yet sent) → REJECTED.
 *
 * On completion (one transaction): payment.refundedAmount += amount and status REFUNDED / PARTIALLY_REFUNDED;
 * ledger REFUND reversing the payment's capture lines pro rata (balanced; remainders go to the largest line);
 * CommissionRecords reduced proportionally (REVERSED when nothing is left; already-approved/paid settlements
 * get a SettlementAdjustment deducted from the party's next settlement); purpose handler onRefunded; then
 * notification to the payer (single-vendor: there are no payees to tell). Gateway fees are not reversed (providers keep them).
 */
import { prisma, type Payment, type Prisma, type Refund, type Tx } from '../../lib/db';
import { AppError, badRequest, conflict, notFound } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { applyBps } from '../../lib/money';
import { generateRef } from '../../lib/refs';
import { postLedgerTransaction, type LedgerEntryInput } from '../finance/ledger';
import { lockPayment, readMeta } from './meta';
import { notifyFinanceAdmins, notifyRefundCompleted } from './notifications';
import { adapterForPayment } from './providers';
import { getPaymentPurposeHandler } from './registry';
import { sanitizeProviderPayload } from './sanitize';
import { rupees } from './util';

const OPEN_REFUND = ['REQUESTED', 'APPROVED', 'PROCESSING'] as const;

async function lockRefund(tx: Tx, refundId: string): Promise<Refund> {
  await tx.$queryRaw`SELECT "id" FROM "Refund" WHERE "id" = ${refundId}::uuid FOR UPDATE`;
  const refund = await tx.refund.findUnique({ where: { id: refundId } });
  if (!refund) throw notFound('Refund not found.');
  return refund;
}

async function openRefundTotal(tx: Tx, paymentId: string, excludeRefundId?: string): Promise<number> {
  const sum = await tx.refund.aggregate({
    where: { paymentId, status: { in: [...OPEN_REFUND] }, ...(excludeRefundId ? { id: { not: excludeRefundId } } : {}) },
    _sum: { amount: true },
  });
  return sum._sum.amount ?? 0;
}

/** Refundable remainder of a payment (whole PKR). */
export async function getRefundableAmount(paymentId: string, db: Tx | typeof prisma = prisma): Promise<number> {
  const payment = await db.payment.findUnique({ where: { id: paymentId } });
  if (!payment || (payment.status !== 'SUCCESSFUL' && payment.status !== 'PARTIALLY_REFUNDED')) return 0;
  const open = await db.refund.aggregate({ where: { paymentId, status: { in: [...OPEN_REFUND] } }, _sum: { amount: true } });
  return Math.max(0, payment.amount - payment.refundedAmount - (open._sum.amount ?? 0));
}

/** Opens a refund request. */
export async function requestRefund(input: { paymentId: string; amount: number; reason: string; requestedByUserId: string; complaintId?: string | null }): Promise<Refund> {
  if (!Number.isSafeInteger(input.amount) || input.amount < 1) throw badRequest('Refund amount must be a whole number of rupees (at least Rs 1).', { fields: { amount: 'Must be at least 1.' } });
  const reason = input.reason.trim();
  if (!reason) throw badRequest('Please give a reason for the refund.', { fields: { reason: 'This field is required.' } });
  const refund = await prisma.$transaction(async (tx) => {
    const payment = await lockPayment(tx, input.paymentId).catch(() => null);
    if (!payment) throw notFound('Payment not found.');
    if (payment.status !== 'SUCCESSFUL' && payment.status !== 'PARTIALLY_REFUNDED') throw conflict('Only successful payments can be refunded.', { status: payment.status });
    const refundable = payment.amount - payment.refundedAmount - (await openRefundTotal(tx, payment.id));
    if (input.amount > refundable) {
      throw new AppError('REFUND_EXCEEDS_REMAINDER', `The refund can be at most ${rupees(Math.max(refundable, 0))}.`, { statusCode: 409, details: { refundable: Math.max(refundable, 0) } });
    }
    if (input.complaintId) {
      const complaint = await tx.complaint.findUnique({ where: { id: input.complaintId }, select: { id: true } });
      if (!complaint) throw badRequest('Complaint not found.', { fields: { complaintId: 'Unknown complaint.' } });
    }
    const created = await tx.refund.create({
      data: { ref: generateRef('RFD'), paymentId: payment.id, amount: input.amount, reason: reason.slice(0, 1000), status: 'REQUESTED', requestedByUserId: input.requestedByUserId, complaintId: input.complaintId ?? null },
    });
    await tx.auditLog.create({ data: { actorUserId: input.requestedByUserId, action: 'refund.request', entityType: 'Refund', entityId: created.id, after: { paymentId: payment.id, amount: input.amount } } });
    return created;
  });
  await notifyFinanceAdmins({ type: 'REFUND_REQUESTED', title: 'Refund requested', body: `${refund.ref}: ${rupees(refund.amount)} - ${refund.reason}`, data: { refundId: refund.id, paymentId: refund.paymentId } });
  return refund;
}

/** Splits `total` over `caps` proportionally (floors), remainder to the largest line first, never above a cap. */
export function allocateCapped(total: number, caps: readonly number[]): number[] {
  const capSum = caps.reduce((a, b) => a + b, 0);
  if (capSum <= 0 || total <= 0) return caps.map(() => 0);
  const target = Math.min(total, capSum);
  const parts = caps.map((cap) => Math.floor((cap * target) / capSum));
  let remainder = target - parts.reduce((a, b) => a + b, 0);
  const order = caps.map((cap, index) => ({ cap, index })).sort((a, b) => b.cap - a.cap || a.index - b.index);
  while (remainder > 0) {
    let progressed = false;
    for (const { index } of order) {
      if (remainder <= 0) break;
      const room = (caps[index] ?? 0) - (parts[index] ?? 0);
      if (room <= 0) continue;
      const add = Math.min(room, remainder);
      parts[index] = (parts[index] ?? 0) + add;
      remainder -= add;
      progressed = true;
    }
    if (!progressed) break;
  }
  return parts;
}

interface CaptureLine {
  account: LedgerEntryInput['account'];
  partyUserId: string | null;
  side: 'debit' | 'credit';
  remaining: number;
}

/** Ledger REFUND entries reversing the capture lines pro rata (balanced). */
export async function refundLedgerEntries(tx: Tx, paymentId: string, amount: number): Promise<LedgerEntryInput[]> {
  const txns = await tx.ledgerTransaction.findMany({ where: { paymentId, type: { in: ['PAYMENT_CAPTURE', 'REFUND'] } }, include: { entries: true } });
  const lines = new Map<string, CaptureLine>();
  for (const txn of txns.filter((t) => t.type === 'PAYMENT_CAPTURE')) {
    for (const e of txn.entries) {
      const side = e.debit > 0 ? 'debit' : 'credit';
      const key = `${e.account}|${e.partyUserId ?? ''}|${side}`;
      const line = lines.get(key) ?? { account: e.account, partyUserId: e.partyUserId, side, remaining: 0 };
      line.remaining += e.debit + e.credit;
      lines.set(key, line);
    }
  }
  for (const txn of txns.filter((t) => t.type === 'REFUND')) {
    for (const e of txn.entries) {
      // A reversal credits a captured debit line and debits a captured credit line.
      const side = e.credit > 0 ? 'debit' : 'credit';
      const line = lines.get(`${e.account}|${e.partyUserId ?? ''}|${side}`);
      if (line) line.remaining -= e.debit + e.credit;
    }
  }
  const debitLines = [...lines.values()].filter((l) => l.side === 'debit' && l.remaining > 0);
  const creditLines = [...lines.values()].filter((l) => l.side === 'credit' && l.remaining > 0);
  const entries: LedgerEntryInput[] = [];
  const reverse = (side: CaptureLine[], kind: 'credit' | 'debit', fallback: LedgerEntryInput['account']) => {
    const parts = allocateCapped(amount, side.map((l) => l.remaining));
    let allocated = 0;
    side.forEach((line, index) => {
      const value = parts[index] ?? 0;
      if (value > 0) {
        entries.push({ account: line.account, partyUserId: line.partyUserId, [kind]: value });
        allocated += value;
      }
    });
    if (allocated < amount) entries.push({ account: fallback, [kind]: amount - allocated });
  };
  if (debitLines.length === 0 && creditLines.length === 0) {
    logger.warn({ paymentId }, 'Refund on a payment without capture ledger entries - booked against CUSTOMER_REFUNDS');
  }
  reverse(debitLines, 'credit', 'GATEWAY_CLEARING');
  reverse(creditLines, 'debit', 'CUSTOMER_REFUNDS');
  return entries;
}

/** Reduces commission records proportionally; returns the parties involved. */
async function adjustCommissions(tx: Tx, payment: Payment, refund: Refund): Promise<string[]> {
  const records = await tx.commissionRecord.findMany({ where: { paymentId: payment.id, status: { not: 'REVERSED' } }, include: { settlement: true }, orderBy: { createdAt: 'asc' } });
  if (records.length === 0) return [];
  const shares = allocateCapped(refund.amount, records.map((r) => r.grossAmount));
  const touchedSettlements = new Set<string>();
  for (const [index, record] of records.entries()) {
    const share = shares[index] ?? 0;
    if (share <= 0) continue;
    const gross = record.grossAmount - share;
    const commission = gross > 0 ? applyBps(gross, record.rateBps) : 0;
    const net = gross - commission;
    const netDelta = record.netAmount - net;
    await tx.commissionRecord.update({
      where: { id: record.id },
      data: { grossAmount: gross, commissionAmount: commission, netAmount: net, ...(gross === 0 ? { status: 'REVERSED', reversedAt: new Date() } : {}) },
    });
    const settlement = record.settlement;
    if (settlement && (settlement.status === 'APPROVED' || settlement.status === 'PAID')) {
      if (netDelta > 0) {
        await tx.settlementAdjustment.create({
          data: { partyUserId: record.partyUserId, partyType: record.kind === 'SERVICE' ? 'PROFESSIONAL' : 'SUPPLIER', commissionRecordId: record.id, refundId: refund.id, amount: netDelta },
        });
      }
    } else if (settlement) {
      touchedSettlements.add(settlement.id);
    }
  }
  for (const settlementId of touchedSettlements) {
    const sums = await tx.commissionRecord.aggregate({ where: { settlementId }, _sum: { grossAmount: true, commissionAmount: true, netAmount: true } });
    const settlement = await tx.settlement.findUniqueOrThrow({ where: { id: settlementId } });
    await tx.settlement.update({
      where: { id: settlementId },
      data: {
        grossAmount: sums._sum.grossAmount ?? 0,
        commissionAmount: sums._sum.commissionAmount ?? 0,
        netPayable: Math.max(0, (sums._sum.netAmount ?? 0) - settlement.refundAdjustments),
      },
    });
  }
  return [...new Set(records.map((r) => r.partyUserId))];
}

/** Completes a refund (idempotent). */
async function completeRefund(refundId: string, info: { actorUserId: string; providerRefundId?: string | null; manualReference?: string | null; isManual?: boolean }): Promise<Refund> {
  let post: (() => Promise<void>) | null = null;
  const result = await prisma.$transaction(
    async (tx) => {
      const refund = await lockRefund(tx, refundId);
      if (refund.status === 'COMPLETED') return refund;
      if (refund.status === 'REJECTED' || refund.status === 'FAILED' || refund.status === 'REQUESTED') throw conflict(`This refund is ${refund.status.toLowerCase()} and cannot be completed.`);
      const payment = await lockPayment(tx, refund.paymentId);
      const refunded = payment.refundedAmount + refund.amount;
      if (refunded > payment.amount) throw conflict('This refund would exceed the amount paid.');
      const completed = await tx.refund.update({
        where: { id: refund.id },
        data: {
          status: 'COMPLETED',
          processedAt: new Date(),
          providerRefundId: info.providerRefundId ?? refund.providerRefundId,
          manualReference: info.manualReference ?? refund.manualReference,
          isManual: info.isManual ?? refund.isManual,
          failureMessage: null,
        },
      });
      const meta = readMeta(payment);
      const fullyRefunded = refunded === payment.amount;
      const updatedPayment = await tx.payment.update({
        where: { id: payment.id },
        data: {
          refundedAmount: refunded,
          status: fullyRefunded ? 'REFUNDED' : 'PARTIALLY_REFUNDED',
          ...(fullyRefunded && meta.unapplied && payment.reviewRequired
            ? { reviewRequired: false, reviewedAt: new Date(), reviewedByUserId: info.actorUserId, reviewNote: `Resolved: refunded in full (${completed.ref})` }
            : {}),
        },
      });
      await postLedgerTransaction(tx, {
        type: 'REFUND',
        paymentId: payment.id,
        refundId: completed.id,
        description: `Refund ${completed.ref} for payment ${payment.ref}`,
        entries: await refundLedgerEntries(tx, payment.id, completed.amount),
      });
      await adjustCommissions(tx, updatedPayment, completed);
      if (!meta.unapplied) await getPaymentPurposeHandler(updatedPayment.purpose).onRefunded?.(tx, updatedPayment, completed);
      await tx.auditLog.create({
        data: { actorUserId: info.actorUserId, action: 'refund.complete', entityType: 'Refund', entityId: completed.id, after: { amount: completed.amount, isManual: completed.isManual, manualReference: completed.manualReference } },
      });
      post = () => notifyRefundCompleted(updatedPayment, completed);
      return completed;
    },
    { timeout: 30_000, maxWait: 15_000 },
  );
  if (post) await (post as () => Promise<void>)().catch((error: unknown) => logger.error({ err: error, refundId }, 'Refund notifications failed'));
  return result;
}

/** Approves a refund: provider refund API when supported, otherwise a manual (bank-side) refund. */
export async function approveRefund(refundId: string, adminUserId: string): Promise<Refund> {
  const prepared = await prisma.$transaction(async (tx) => {
    const refund = await lockRefund(tx, refundId);
    if (refund.status !== 'REQUESTED') throw conflict(`This refund is ${refund.status.toLowerCase()} and cannot be approved again.`);
    const payment = await lockPayment(tx, refund.paymentId);
    if (payment.status !== 'SUCCESSFUL' && payment.status !== 'PARTIALLY_REFUNDED') throw conflict('The payment can no longer be refunded.');
    const refundable = payment.amount - payment.refundedAmount - (await openRefundTotal(tx, payment.id, refund.id));
    if (refund.amount > refundable) throw new AppError('REFUND_EXCEEDS_REMAINDER', `The refund can be at most ${rupees(Math.max(refundable, 0))}.`, { statusCode: 409, details: { refundable } });
    const adapter = adapterForPayment(payment);
    const viaApi = Boolean(adapter?.refund && adapter.isConfigured());
    const updated = await tx.refund.update({ where: { id: refund.id }, data: { status: viaApi ? 'PROCESSING' : 'APPROVED', isManual: !viaApi, approvedByUserId: adminUserId } });
    await tx.auditLog.create({ data: { actorUserId: adminUserId, action: 'refund.approve', entityType: 'Refund', entityId: refund.id, after: { viaApi } } });
    return { refund: updated, payment, viaApi };
  });
  if (!prepared.viaApi) return prepared.refund;
  const adapter = adapterForPayment(prepared.payment);
  if (!adapter?.refund) return prepared.refund;
  let outcome;
  try {
    outcome = await adapter.refund(prepared.payment, prepared.refund.amount, { refundRef: prepared.refund.ref });
  } catch (error) {
    logger.error({ err: error, refundId }, 'Provider refund call failed');
    outcome = { status: 'PROCESSING' as const, message: 'The provider did not confirm the refund. Check the provider dashboard before retrying.', events: [] };
  }
  for (const event of outcome.events ?? []) {
    await prisma.paymentEvent
      .create({
        data: { paymentId: prepared.payment.id, provider: prepared.payment.provider, kind: event.kind, payload: sanitizeProviderPayload(event.payload) as Prisma.InputJsonValue, signatureValid: event.signatureValid ?? null, processed: true, processingError: event.processingError ?? null },
      })
      .catch(() => undefined);
  }
  switch (outcome.status) {
    case 'COMPLETED':
      return completeRefund(refundId, { actorUserId: adminUserId, providerRefundId: outcome.providerRefundId ?? null, isManual: false });
    case 'MANUAL_REQUIRED':
      return prisma.refund.update({ where: { id: refundId }, data: { status: 'APPROVED', isManual: true, failureMessage: outcome.message ?? null } });
    case 'FAILED':
      return prisma.refund.update({ where: { id: refundId }, data: { status: 'FAILED', failureMessage: outcome.message ?? 'The provider refused the refund.' } });
    case 'PROCESSING':
    default:
      return prisma.refund.update({ where: { id: refundId }, data: { failureMessage: outcome.message ?? null } });
  }
}

/** Records a refund made outside the app (bank transfer / provider portal). */
export async function completeManualRefund(refundId: string, adminUserId: string, reference: string): Promise<Refund> {
  const ref = reference.trim();
  if (!ref) throw badRequest('Enter the bank or portal reference of the refund.', { fields: { reference: 'This field is required.' } });
  const refund = await prisma.refund.findUnique({ where: { id: refundId } });
  if (!refund) throw notFound('Refund not found.');
  if (refund.status !== 'APPROVED' && refund.status !== 'PROCESSING') throw conflict(`This refund is ${refund.status.toLowerCase()}; approve it first.`);
  return completeRefund(refundId, { actorUserId: adminUserId, manualReference: ref.slice(0, 200), isManual: true });
}

/** Rejects a refund request (REQUESTED, or APPROVED manual refunds not yet sent). */
export async function rejectRefund(refundId: string, adminUserId: string, reason: string): Promise<Refund> {
  const why = reason.trim();
  if (!why) throw badRequest('Please give a reason.', { fields: { reason: 'This field is required.' } });
  return prisma.$transaction(async (tx) => {
    const refund = await lockRefund(tx, refundId);
    if (refund.status !== 'REQUESTED' && !(refund.status === 'APPROVED' && refund.isManual)) throw conflict(`This refund is ${refund.status.toLowerCase()} and cannot be rejected.`);
    const updated = await tx.refund.update({ where: { id: refund.id }, data: { status: 'REJECTED', failureMessage: why.slice(0, 1000), approvedByUserId: adminUserId } });
    await tx.auditLog.create({ data: { actorUserId: adminUserId, action: 'refund.reject', entityType: 'Refund', entityId: refund.id, after: { reason: why } } });
    return updated;
  });
}
