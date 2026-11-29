/**
 * Payments background jobs (registered at import; started by src/server.ts; never in tests):
 *   payments.initiateQueuedWallets  every 10 s   wallet approval requests not sent yet (crash recovery)
 *   payments.inquirePending         every 10 s   due status inquiries (Payment.nextInquiryAt), incl. late checks
 *   payments.expireStale            every 60 s   PENDING/PROCESSING past their adapter's expiry deadline → one final
 *                                                inquiry, then EXPIRED + onFailed
 *   payments.dailyReconciliation    hourly       once per Pakistan day: ledger reconciliation of yesterday and a
 *                                                provider re-check of the last 3 days' unsuccessful payments that
 *                                                reached a provider (JazzCash/Easypaisa reconciliation duty)
 * (Single-vendor: the subscriptions.lifecycle and promotions.sponsoredLifecycle jobs were removed.)
 */
import { prisma } from '../../lib/db';
import { registerJob, type JobContext } from '../../lib/jobs';
import { reconcile } from '../finance/reconciliation';
import { inquireAndApply, runWalletInitiation } from './inquiry';
import { readMeta } from './meta';
import { notifyFinanceAdmins } from './notifications';
import { adapterForPayment } from './providers';
import { closePaymentInternally, OPEN_STATUSES } from './state';
import { karachiDateParts } from './util';

/** Sends queued wallet requests older than 5 s (the normal path sends them right after POST /payments). */
export async function initiateQueuedWallets(ctx?: Pick<JobContext, 'signal'>): Promise<number> {
  const queued = await prisma.payment.findMany({
    where: { status: 'PENDING', createdAt: { lt: new Date(Date.now() - 5_000) }, metadata: { path: ['walletInit'], equals: 'QUEUED' } },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
    take: 20,
  });
  for (const row of queued) {
    if (ctx?.signal.aborted) break;
    await runWalletInitiation(row.id);
  }
  return queued.length;
}

/** Runs the inquiries that are due. */
export async function inquireDuePayments(ctx?: Pick<JobContext, 'signal'>): Promise<number> {
  const now = new Date();
  const due = await prisma.payment.findMany({
    where: {
      nextInquiryAt: { lte: now },
      OR: [{ status: { in: ['PENDING', 'PROCESSING'] } }, { status: { in: ['EXPIRED', 'FAILED'] }, createdAt: { gt: new Date(now.getTime() - 24 * 3_600_000) } }],
    },
    select: { id: true },
    orderBy: { nextInquiryAt: 'asc' },
    take: 50,
  });
  for (const row of due) {
    if (ctx?.signal.aborted) break;
    const outcome = await inquireAndApply(row.id, { reason: 'JOB' });
    if (outcome === null) {
      // Nothing to ask (throttled or not inquirable): push the schedule so the row does not spin.
      await prisma.payment.updateMany({ where: { id: row.id, nextInquiryAt: { lte: now } }, data: { nextInquiryAt: new Date(now.getTime() + 60_000) } });
    }
  }
  return due.length;
}

/** Expires open payments past their deadline (after one final inquiry). */
export async function expireStalePayments(ctx?: Pick<JobContext, 'signal'>): Promise<number> {
  const now = new Date();
  const candidates = await prisma.payment.findMany({ where: { status: { in: ['PENDING', 'PROCESSING'] }, expiresAt: { lt: now } }, orderBy: { expiresAt: 'asc' }, take: 100 });
  let expired = 0;
  for (const payment of candidates) {
    if (ctx?.signal.aborted) break;
    const adapter = adapterForPayment(payment);
    if (adapter && adapter.expiryDeadline(payment) > now) continue;
    if (adapter?.isConfigured() && adapter.canInquire(payment)) await inquireAndApply(payment.id, { reason: 'EXPIRY', force: true });
    const fresh = await prisma.payment.findUnique({ where: { id: payment.id } });
    if (!fresh || !OPEN_STATUSES.has(fresh.status)) continue;
    const reached = Boolean(readMeta(fresh).walletInit === 'SENT' || readMeta(fresh).lastLaunchAt || fresh.providerTxnId);
    const result = await closePaymentInternally(payment.id, {
      status: 'EXPIRED',
      failureCode: 'PAYMENT_EXPIRED',
      failureMessage: reached ? 'The payment was not confirmed in time. If money was taken, it will be refunded or applied automatically.' : 'This payment request expired. Please try again.',
    });
    if (result.changed) expired += 1;
  }
  return expired;
}

const RECON_KEY = 'payments.reconciliation.lastRunDate';

/** Once per Pakistan day: reconcile yesterday and re-check recent unsuccessful provider payments. */
export async function dailyReconciliation(now = new Date()): Promise<{ ran: boolean; mismatches: number; rechecked: number }> {
  const p = karachiDateParts(now);
  const today = `${p.y}-${p.m}-${p.d}`;
  const last = await prisma.appSetting.findUnique({ where: { key: RECON_KEY }, select: { value: true } });
  if (last?.value === today) return { ran: false, mismatches: 0, rechecked: 0 };
  await prisma.appSetting.upsert({
    where: { key: RECON_KEY },
    create: { key: RECON_KEY, value: today, description: 'Internal: last day the automatic payment reconciliation ran (Asia/Karachi).' },
    update: { value: today },
  });
  // Yesterday in Pakistan time (UTC+5, no DST).
  const startOfToday = new Date(Date.UTC(Number(p.y), Number(p.m) - 1, Number(p.d)) - 5 * 3_600_000);
  const report = await reconcile(new Date(startOfToday.getTime() - 24 * 3_600_000), startOfToday);
  if (!report.ok) {
    await notifyFinanceAdmins({
      type: 'RECONCILIATION_MISMATCH',
      title: 'Payment reconciliation found differences',
      body: `${report.mismatches.length} difference(s) between payments and the ledger for ${new Date(startOfToday.getTime() - 1).toISOString().slice(0, 10)}. Open Finance → Reconciliation.`,
      data: { from: report.from, to: report.to },
    });
  }
  const recent = await prisma.payment.findMany({
    where: { status: { in: ['FAILED', 'EXPIRED'] }, isSimulated: false, createdAt: { gt: new Date(now.getTime() - 3 * 24 * 3_600_000) }, failureCode: { notIn: ['CASH_METHOD_REJECTED', 'VERIFICATION_MISMATCH'] } },
    select: { id: true },
    take: 200,
  });
  let rechecked = 0;
  for (const row of recent) {
    const payment = await prisma.payment.findUnique({ where: { id: row.id } });
    if (!payment) continue;
    const meta = readMeta(payment);
    if (meta.walletInit !== 'SENT' && !meta.lastLaunchAt && !payment.providerTxnId) continue;
    await prisma.payment.update({ where: { id: payment.id }, data: { nextInquiryAt: new Date() } });
    if (await inquireAndApply(payment.id, { reason: 'JOB', force: true })) rechecked += 1;
  }
  return { ran: true, mismatches: report.mismatches.length, rechecked };
}

registerJob('payments.initiateQueuedWallets', 10_000, (ctx) => initiateQueuedWallets(ctx).then(() => undefined));
registerJob('payments.inquirePending', 10_000, (ctx) => inquireDuePayments(ctx).then(() => undefined));
registerJob('payments.expireStale', 60_000, (ctx) => expireStalePayments(ctx).then(() => undefined));
registerJob('payments.dailyReconciliation', 60 * 60_000, () => dailyReconciliation().then(() => undefined), { runOnStart: false });
