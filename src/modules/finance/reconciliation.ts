/**
 * Reconciliation - OWNER: PAYMENTS (exposed to finance admins).
 *
 *   reconcile(from, to)
 *       SUCCESSFUL (incl. refunded) payments paid in [from, to) vs PAYMENT_CAPTURE ledger debits on
 *       GATEWAY_CLEARING, and COMPLETED refunds processed in [from, to) vs REFUND ledger credits on
 *       GATEWAY_CLEARING; also captures booked for payments that never succeeded and refundedAmount drift.
 *   importSettlementReport(provider, csv, { importedByUserId })
 *       Reads a provider settlement report (CSV; Safepay's XLSX exported as CSV) and records gateway fees per
 *       payment, matched by our reference (or the provider transaction id): Payment.gatewayFee, ledger
 *       GATEWAY_FEE (Dr GATEWAY_FEES_EXPENSE, Cr GATEWAY_CLEARING) and an Expense PAYMENT_GATEWAY_FEES.
 *       Idempotent per payment (Expense.reference = "<provider>:<payment ref>").
 */
import { parse } from 'csv-parse/sync';

import { prisma, type Payment } from '../../lib/db';
import { badRequest } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { postLedgerTransaction } from './ledger';

/** One reconciliation finding. */
export interface ReconciliationMismatch {
  type: 'MISSING_CAPTURE' | 'CAPTURE_AMOUNT_MISMATCH' | 'CAPTURE_WITHOUT_PAYMENT' | 'MISSING_REFUND_REVERSAL' | 'REFUND_AMOUNT_MISMATCH' | 'REFUNDED_AMOUNT_MISMATCH';
  paymentId: string | null;
  paymentRef: string | null;
  refundId?: string | null;
  expected: number;
  actual: number;
}

/** Result of {@link reconcile}. */
export interface ReconciliationReport {
  from: string;
  to: string;
  ok: boolean;
  totals: { payments: number; paidAmount: number; captured: number; refunds: number; refundedAmount: number; reversed: number; reviewRequired: number };
  mismatches: ReconciliationMismatch[];
}

/** Compares payments and refunds of a period with the ledger. */
export async function reconcile(from: Date, to: Date): Promise<ReconciliationReport> {
  if (!(from < to)) throw badRequest('"from" must be before "to".', { fields: { to: 'Must be after "from".' } });
  const payments = await prisma.payment.findMany({
    where: { status: { in: ['SUCCESSFUL', 'PARTIALLY_REFUNDED', 'REFUNDED'] }, paidAt: { gte: from, lt: to } },
    select: { id: true, ref: true, amount: true, refundedAmount: true },
  });
  const ids = payments.map((p) => p.id);
  const captureEntries = ids.length
    ? await prisma.ledgerEntry.findMany({ where: { account: 'GATEWAY_CLEARING', transaction: { type: 'PAYMENT_CAPTURE', paymentId: { in: ids } } }, select: { debit: true, credit: true, transaction: { select: { paymentId: true } } } })
    : [];
  const captured = new Map<string, number>();
  for (const entry of captureEntries) {
    const id = entry.transaction.paymentId as string;
    captured.set(id, (captured.get(id) ?? 0) + entry.debit - entry.credit);
  }
  const mismatches: ReconciliationMismatch[] = [];
  for (const payment of payments) {
    const amount = captured.get(payment.id);
    if (amount === undefined) mismatches.push({ type: 'MISSING_CAPTURE', paymentId: payment.id, paymentRef: payment.ref, expected: payment.amount, actual: 0 });
    else if (amount !== payment.amount) mismatches.push({ type: 'CAPTURE_AMOUNT_MISMATCH', paymentId: payment.id, paymentRef: payment.ref, expected: payment.amount, actual: amount });
  }
  const orphanCaptures = await prisma.ledgerTransaction.findMany({
    where: { type: 'PAYMENT_CAPTURE', occurredAt: { gte: from, lt: to }, OR: [{ paymentId: null }, { payment: { status: { notIn: ['SUCCESSFUL', 'PARTIALLY_REFUNDED', 'REFUNDED'] } } }] },
    select: { paymentId: true, payment: { select: { ref: true } }, entries: { where: { account: 'GATEWAY_CLEARING' }, select: { debit: true } } },
  });
  for (const txn of orphanCaptures) {
    mismatches.push({ type: 'CAPTURE_WITHOUT_PAYMENT', paymentId: txn.paymentId, paymentRef: txn.payment?.ref ?? null, expected: 0, actual: txn.entries.reduce((s, e) => s + e.debit, 0) });
  }

  const refunds = await prisma.refund.findMany({ where: { status: 'COMPLETED', processedAt: { gte: from, lt: to } }, select: { id: true, amount: true, paymentId: true, payment: { select: { ref: true } } } });
  const reversalEntries = refunds.length
    ? await prisma.ledgerEntry.findMany({ where: { account: 'GATEWAY_CLEARING', transaction: { type: 'REFUND', refundId: { in: refunds.map((r) => r.id) } } }, select: { credit: true, debit: true, transaction: { select: { refundId: true } } } })
    : [];
  const reversed = new Map<string, number>();
  for (const entry of reversalEntries) {
    const id = entry.transaction.refundId as string;
    reversed.set(id, (reversed.get(id) ?? 0) + entry.credit - entry.debit);
  }
  for (const refund of refunds) {
    const amount = reversed.get(refund.id);
    if (amount === undefined) mismatches.push({ type: 'MISSING_REFUND_REVERSAL', paymentId: refund.paymentId, paymentRef: refund.payment.ref, refundId: refund.id, expected: refund.amount, actual: 0 });
    else if (amount !== refund.amount) mismatches.push({ type: 'REFUND_AMOUNT_MISMATCH', paymentId: refund.paymentId, paymentRef: refund.payment.ref, refundId: refund.id, expected: refund.amount, actual: amount });
  }

  if (ids.length) {
    const completed = await prisma.refund.groupBy({ by: ['paymentId'], where: { status: 'COMPLETED', paymentId: { in: ids } }, _sum: { amount: true } });
    const completedBy = new Map(completed.map((row) => [row.paymentId, row._sum.amount ?? 0]));
    for (const payment of payments) {
      const sum = completedBy.get(payment.id) ?? 0;
      if (sum !== payment.refundedAmount) mismatches.push({ type: 'REFUNDED_AMOUNT_MISMATCH', paymentId: payment.id, paymentRef: payment.ref, expected: sum, actual: payment.refundedAmount });
    }
  }

  const reviewRequired = await prisma.payment.count({ where: { reviewRequired: true } });
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    ok: mismatches.length === 0,
    totals: {
      payments: payments.length,
      paidAmount: payments.reduce((s, p) => s + p.amount, 0),
      captured: [...captured.values()].reduce((a, b) => a + b, 0),
      refunds: refunds.length,
      refundedAmount: refunds.reduce((s, r) => s + r.amount, 0),
      reversed: [...reversed.values()].reduce((a, b) => a + b, 0),
      reviewRequired,
    },
    mismatches,
  };
}

/** Providers whose settlement reports can be imported. */
export const SETTLEMENT_REPORT_PROVIDERS = ['jazzcash', 'easypaisa', 'safepay'] as const;
export type SettlementReportProvider = (typeof SETTLEMENT_REPORT_PROVIDERS)[number];

const PROVIDER_LABEL: Record<SettlementReportProvider, string> = { jazzcash: 'JazzCash', easypaisa: 'Easypaisa', safepay: 'Safepay' };

const COLUMNS = {
  ref: ['order id (merchant)', 'order_id', 'orderid', 'order id', 'pp_txnrefno', 'txnrefno', 'transaction reference', 'merchant reference', 'payment ref', 'ref', 'reference'],
  providerTxn: ['tracker id', 'tracker', 'transaction id', 'rrn #', 'rrn', 'pp_retreivalreferenceno', 'pp_retrievalreferenceno'],
  amount: ['transaction amount', 'amount', 'pp_amount', 'gross amount'],
  fee: ['mdr', 'fee', 'fees', 'charges', 'gateway fee', 'merchant fee'],
  tax: ['sales tax', 'tax', 'fed'],
  date: ['settlement date', 'date', 'transaction date'],
} as const;

function pick(row: Record<string, string>, names: readonly string[]): string | null {
  for (const [key, value] of Object.entries(row)) {
    if (names.includes(key.trim().toLowerCase()) && value !== undefined && String(value).trim() !== '') return String(value).trim();
  }
  return null;
}

function money(value: string | null): number | null {
  if (value === null) return null;
  const n = Number(value.replace(/[,\s]|Rs\.?|PKR/gi, ''));
  return Number.isFinite(n) ? n : null;
}

function paymentRefCandidates(raw: string): string[] {
  const value = raw.trim().toUpperCase();
  const out = new Set<string>([value]);
  const compact = /^PWPAY([0-9A-Z]{6,12})$/.exec(value);
  if (compact?.[1]) out.add(`PW-PAY-${compact[1]}`);
  return [...out];
}

/** Summary of {@link importSettlementReport}. */
export interface SettlementImportResult {
  provider: SettlementReportProvider;
  rows: number;
  matched: number;
  feesRecorded: number;
  feeTotal: number;
  duplicates: number;
  unmatched: Array<{ row: number; reference: string | null }>;
  amountMismatches: Array<{ row: number; paymentRef: string; reportAmount: number; paymentAmount: number }>;
}

/** Imports a provider settlement report and records gateway fees. */
export async function importSettlementReport(provider: SettlementReportProvider, csv: string, options: { importedByUserId: string }): Promise<SettlementImportResult> {
  if (!SETTLEMENT_REPORT_PROVIDERS.includes(provider)) throw badRequest('Unknown provider.', { fields: { provider: 'Use jazzcash, easypaisa or safepay.' } });
  let rows: Array<Record<string, string>>;
  try {
    rows = parse(csv, { columns: true, skip_empty_lines: true, trim: true, bom: true, relax_column_count: true }) as Array<Record<string, string>>;
  } catch {
    throw badRequest('The file is not a readable CSV. Export the report as CSV with a header row.', { fields: { csv: 'Invalid CSV.' } });
  }
  if (rows.length === 0) throw badRequest('The report has no rows.', { fields: { csv: 'No rows.' } });
  if (rows.length > 20_000) throw badRequest('The report is too large (max 20,000 rows). Split it by date.', { fields: { csv: 'Too many rows.' } });
  const result: SettlementImportResult = { provider, rows: rows.length, matched: 0, feesRecorded: 0, feeTotal: 0, duplicates: 0, unmatched: [], amountMismatches: [] };
  for (const [index, row] of rows.entries()) {
    const rowNumber = index + 2;
    const ref = pick(row, COLUMNS.ref);
    const txn = pick(row, COLUMNS.providerTxn);
    let payment: Payment | null = null;
    if (ref) payment = await prisma.payment.findFirst({ where: { provider, isSimulated: false, OR: [{ ref: { in: paymentRefCandidates(ref) } }, { providerRef: ref }] } });
    if (!payment && txn) payment = await prisma.payment.findFirst({ where: { provider, isSimulated: false, providerTxnId: txn } });
    if (!payment) {
      result.unmatched.push({ row: rowNumber, reference: ref ?? txn });
      continue;
    }
    result.matched += 1;
    const reportAmount = money(pick(row, COLUMNS.amount));
    if (reportAmount !== null && Math.round(reportAmount) !== payment.amount) {
      result.amountMismatches.push({ row: rowNumber, paymentRef: payment.ref, reportAmount, paymentAmount: payment.amount });
    }
    const fee = Math.round((money(pick(row, COLUMNS.fee)) ?? 0) + (money(pick(row, COLUMNS.tax)) ?? 0));
    if (fee <= 0) continue;
    const reference = `${provider}:${payment.ref}`;
    const dateText = pick(row, COLUMNS.date);
    const parsedDate = dateText ? new Date(dateText) : null;
    const incurredOn = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : new Date();
    const paymentId = payment.id;
    const paymentRef = payment.ref;
    try {
      const recorded = await prisma.$transaction(async (tx) => {
        const existing = await tx.expense.findFirst({ where: { reference, category: 'PAYMENT_GATEWAY_FEES' }, select: { id: true } });
        if (existing) return false;
        await tx.payment.update({ where: { id: paymentId }, data: { gatewayFee: fee } });
        await postLedgerTransaction(tx, {
          type: 'GATEWAY_FEE',
          paymentId,
          description: `${PROVIDER_LABEL[provider]} fee for ${paymentRef}`,
          occurredAt: incurredOn,
          entries: [
            { account: 'GATEWAY_FEES_EXPENSE', debit: fee },
            { account: 'GATEWAY_CLEARING', credit: fee },
          ],
        });
        await tx.expense.create({
          data: { category: 'PAYMENT_GATEWAY_FEES', amount: fee, incurredOn, description: `${PROVIDER_LABEL[provider]} fee for payment ${paymentRef}`, vendor: PROVIDER_LABEL[provider], reference, recordedByUserId: options.importedByUserId, isAutomatic: true },
        });
        return true;
      });
      if (recorded) {
        result.feesRecorded += 1;
        result.feeTotal += fee;
      } else {
        result.duplicates += 1;
      }
    } catch (error) {
      logger.error({ err: error, paymentRef }, 'Could not record a gateway fee');
      result.unmatched.push({ row: rowNumber, reference: paymentRef });
    }
  }
  await prisma.auditLog.create({
    data: { actorUserId: options.importedByUserId, action: 'finance.settlement_report.import', entityType: 'Expense', entityId: null, after: { provider, rows: result.rows, matched: result.matched, feesRecorded: result.feesRecorded, feeTotal: result.feeTotal } },
  });
  return result;
}
