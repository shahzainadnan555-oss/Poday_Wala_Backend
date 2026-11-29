/**
 * Projects - BOOKING and MILESTONE payment purpose handlers (registered in ./register.ts). OWNER: PROJECTS.
 *
 * BOOKING   referenceId = bookingId   - FULL_UPFRONT (non-recurring) bookings only; amount = booking total.
 * MILESTONE referenceId = milestoneId - MILESTONES plans and recurring cycles; amount = milestone amount;
 *                                       milestones are paid strictly in sequence.
 *
 * onSucceeded (inside the payments transaction, idempotent per payment):
 *   milestone PAID, booking CONFIRMED on its first payment, project PAID, CommissionRecord PENDING and the
 *   ledger PAYMENT_CAPTURE: Dr GATEWAY_CLEARING (collected) / Cr PROFESSIONAL_PAYABLE (net) /
 *   Cr PLATFORM_COMMISSION_REVENUE (commission). A platform discount (collected < milestone amount) is
 *   absorbed by the platform: the professional's net is always computed on the full milestone amount.
 *   The payments module notifies payer and payees (PAYMENT_SUCCEEDED / PAYMENT_RECEIVED); this handler only
 *   adds the professional's "schedule the job" prompt after the first payment. Late or duplicate payments
 *   are normally booked as unapplied by the payments module (via resolvePayable); if one still reaches this
 *   handler it is recorded as owed back to the customer (Cr CUSTOMER_REFUNDS) and finance is alerted.
 * onFailed: nothing to release (the milestone simply stays payable).
 * onRefunded: the payments module has already posted the REFUND ledger reversal and adjusted the
 *   commission records; this handler moves booking + project to REFUNDED once everything collected for
 *   the booking has been refunded (releasing the payout hold) and records a timeline note otherwise.
 */
import { addMonths } from 'date-fns';

import { prisma, type Payment, type Refund, type Tx } from '../../lib/db';
import { AppError, conflict, notFound } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { formatPKR } from '../../lib/money';
import { computeCommission } from '../finance/commission';
import { postLedgerTransaction, type LedgerEntryInput } from '../finance/ledger';
import { requestRefund } from '../payments/refunds';
import type { PaymentPurposeHandler } from '../payments/registry';
import { PAID_MILESTONE_STATUSES, PAYABLE_BOOKING_STATUSES, UNPAID_MILESTONE_STATUSES } from './constants';
import { runAfterCommit } from './deferred';
import { previousMilestonesPaid } from './dto';
import { notifyAdmins, sendNotice } from './notifications';
import { lockBookingRow, lockProjectRow, recordProjectNote, transitionBooking, transitionProject } from './status';

const clip = (text: string, max = 180) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

// ---------------------------------------------------------------------------------------------------
// resolvePayable (server truth)
// ---------------------------------------------------------------------------------------------------

async function resolveBookingPayable({ referenceId, userId }: { referenceId: string; userId: string }) {
  const booking = await prisma.booking.findUnique({
    where: { id: referenceId },
    include: { milestones: { orderBy: { sequence: 'asc' } }, project: { select: { title: true } } },
  });
  if (!booking || booking.customerId !== userId) throw notFound('Booking not found.');
  if (booking.paymentPlan !== 'FULL_UPFRONT' || booking.isRecurring) {
    const due = booking.milestones.find((m) => m.status === 'AWAITING_PAYMENT');
    throw new AppError('USE_MILESTONE_PAYMENT', 'This booking is paid milestone by milestone. Pay the milestone that is due.', {
      statusCode: 409,
      details: { purpose: 'MILESTONE', referenceId: due?.id ?? null },
    });
  }
  const milestone = booking.milestones[0];
  if (booking.status !== 'AWAITING_PAYMENT' || !milestone || milestone.status !== 'AWAITING_PAYMENT') {
    if (milestone && PAID_MILESTONE_STATUSES.includes(milestone.status)) {
      throw new AppError('ALREADY_PAID', 'This booking has already been paid.', { statusCode: 409 });
    }
    throw conflict('This booking cannot be paid.');
  }
  if (milestone.amount !== booking.totalAmount) throw new Error(`Booking ${booking.id} total does not match its milestone`);
  return { amount: booking.totalAmount, description: clip(`Booking ${booking.ref} · ${booking.project.title}`), currency: 'PKR' as const };
}

async function resolveMilestonePayable({ referenceId, userId }: { referenceId: string; userId: string }) {
  const milestone = await prisma.milestone.findUnique({
    where: { id: referenceId },
    include: {
      booking: {
        include: {
          milestones: { select: { id: true, sequence: true, status: true, amount: true }, orderBy: { sequence: 'asc' } },
          project: { select: { title: true } },
        },
      },
    },
  });
  if (!milestone || milestone.booking.customerId !== userId) throw notFound('Milestone not found.');
  const booking = milestone.booking;
  if (booking.paymentPlan === 'FULL_UPFRONT' && !booking.isRecurring) {
    throw new AppError('USE_BOOKING_PAYMENT', 'This booking is paid in full in one payment.', {
      statusCode: 409,
      details: { purpose: 'BOOKING', referenceId: booking.id },
    });
  }
  if (PAID_MILESTONE_STATUSES.includes(milestone.status)) throw new AppError('ALREADY_PAID', 'This milestone has already been paid.', { statusCode: 409 });
  if (!PAYABLE_BOOKING_STATUSES.includes(booking.status)) throw conflict('This booking cannot be paid right now.');
  if (milestone.status !== 'AWAITING_PAYMENT') throw conflict('This milestone is not due for payment yet.');
  if (!previousMilestonesPaid(booking.milestones, milestone)) {
    const first = booking.milestones.find((m) => !PAID_MILESTONE_STATUSES.includes(m.status));
    throw new AppError('MILESTONE_SEQUENCE', 'Please pay the earlier milestone first.', {
      statusCode: 409,
      details: { referenceId: first?.id ?? null },
    });
  }
  const description = booking.isRecurring
    ? `Monthly maintenance · ${milestone.title} · ${booking.project.title}`
    : `Milestone ${milestone.sequence} of ${booking.milestones.length} · ${milestone.title} · ${booking.project.title}`;
  return { amount: milestone.amount, description: clip(description), currency: 'PKR' as const };
}

// ---------------------------------------------------------------------------------------------------
// onSucceeded
// ---------------------------------------------------------------------------------------------------

async function ledgerExists(paymentId: string, db: Tx | typeof prisma = prisma): Promise<boolean> {
  return (await db.ledgerTransaction.count({ where: { paymentId, type: 'PAYMENT_CAPTURE' } })) > 0;
}

/** Records money we must return (late, duplicate or unmatched payment) and alerts finance after commit. */
async function recordOwedToCustomer(tx: Tx, payment: Payment, reason: string): Promise<void> {
  await postLedgerTransaction(tx, {
    type: 'PAYMENT_CAPTURE',
    paymentId: payment.id,
    description: clip(`${payment.ref} · ${reason} - owed back to the customer`, 300),
    entries: [
      { account: 'GATEWAY_CLEARING', debit: payment.amount },
      { account: 'CUSTOMER_REFUNDS', credit: payment.amount },
    ],
  });
  logger.warn({ paymentId: payment.id, purpose: payment.purpose, referenceId: payment.referenceId, reason }, 'Payment needs a refund');
  // Like the payments module's own "unapplied" handling: open a refund request once the payment is committed
  // (requestRefund notifies finance); if that is not possible, alert finance directly.
  runAfterCommit(
    'projects.payment.needsRefund',
    async () => (await prisma.payment.count({ where: { id: payment.id, status: { in: ['SUCCESSFUL', 'PARTIALLY_REFUNDED'] } } })) > 0 && (await ledgerExists(payment.id)),
    async () => {
      try {
        await requestRefund({
          paymentId: payment.id,
          amount: payment.amount,
          reason: `Automatic: payment received for ${reason}`.slice(0, 900),
          requestedByUserId: payment.payerUserId,
        });
      } catch (error) {
        logger.error({ err: error, paymentId: payment.id }, 'Automatic refund request failed');
        await notifyAdmins(['FINANCE'], {
          type: 'PAYMENT_NEEDS_REFUND',
          title: 'Payment needs a refund',
          body: `Payment ${payment.ref} (${formatPKR(payment.amount)}) arrived for ${reason}. Please refund it to the customer.`,
          route: `/admin/payments/${payment.id}`,
          data: { paymentId: payment.id },
          category: 'PAYMENTS',
        });
      }
    },
  );
}

/** Builds the PAYMENT_CAPTURE entries for a milestone of `gross` collected as `collected`. */
export function captureEntries(gross: number, collected: number, rateBps: number, professionalUserId: string): { entries: LedgerEntryInput[]; commission: ReturnType<typeof computeCommission> } {
  const commission = computeCommission(gross, rateBps);
  const entries: LedgerEntryInput[] = [{ account: 'GATEWAY_CLEARING', debit: collected }];
  if (commission.netAmount > 0) entries.push({ account: 'PROFESSIONAL_PAYABLE', credit: commission.netAmount, partyUserId: professionalUserId });
  if (collected > gross) {
    if (commission.commissionAmount > 0) entries.push({ account: 'PLATFORM_COMMISSION_REVENUE', credit: commission.commissionAmount });
    entries.push({ account: 'CUSTOMER_REFUNDS', credit: collected - gross });
  } else {
    // Platform-funded discount (gross - collected) reduces the platform's commission revenue.
    const platform = commission.commissionAmount - (gross - collected);
    if (platform > 0) entries.push({ account: 'PLATFORM_COMMISSION_REVENUE', credit: platform });
    if (platform < 0) entries.push({ account: 'PLATFORM_COMMISSION_REVENUE', debit: -platform });
  }
  return { entries, commission };
}

async function capturePayment(tx: Tx, payment: Payment, target: { bookingId: string; milestoneId: string | null } | null): Promise<void> {
  if (await ledgerExists(payment.id, tx)) return;
  if (!target) {
    await recordOwedToCustomer(tx, payment, 'an unknown booking or milestone');
    return;
  }
  const head = await tx.booking.findUnique({ where: { id: target.bookingId }, select: { projectId: true } });
  if (!head) {
    await recordOwedToCustomer(tx, payment, 'an unknown booking');
    return;
  }
  await lockProjectRow(tx, head.projectId);
  await lockBookingRow(tx, target.bookingId);
  if (await ledgerExists(payment.id, tx)) return;

  const booking = await tx.booking.findUniqueOrThrow({
    where: { id: target.bookingId },
    include: {
      milestones: { orderBy: { sequence: 'asc' } },
      professional: { select: { userId: true, displayName: true } },
      project: { select: { id: true, title: true, status: true } },
    },
  });
  const milestone = target.milestoneId ? booking.milestones.find((m) => m.id === target.milestoneId) : booking.milestones[0];
  const bookingPayable = PAYABLE_BOOKING_STATUSES.includes(booking.status) || booking.status === 'DISPUTED';
  if (!milestone || !bookingPayable || !UNPAID_MILESTONE_STATUSES.includes(milestone.status) || payment.payerUserId !== booking.customerId) {
    await recordOwedToCustomer(tx, payment, `booking ${booking.ref} that was already paid or is no longer payable`);
    return;
  }

  const now = new Date();
  const paidAt = payment.paidAt ?? now;
  const earlierAllApproved = booking.milestones.filter((m) => m.sequence < milestone.sequence).every((m) => m.status === 'APPROVED');
  await tx.milestone.update({
    where: { id: milestone.id },
    data: { status: booking.status === 'IN_PROGRESS' && earlierAllApproved && milestone.sequence > 1 ? 'IN_PROGRESS' : 'PAID', paidAt },
  });

  const firstPayment = booking.status === 'AWAITING_PAYMENT';
  if (firstPayment) {
    await transitionBooking(tx, {
      bookingId: booking.id,
      from: ['AWAITING_PAYMENT'],
      to: 'CONFIRMED',
      data: {
        confirmedAt: now,
        ...(booking.isRecurring && !booking.recurringStoppedAt && !booking.nextCycleAt
          ? { nextCycleAt: addMonths(milestone.cycleStart && milestone.cycleStart > now ? milestone.cycleStart : now, 1) }
          : {}),
      },
    });
    await transitionProject(tx, {
      projectId: booking.projectId,
      from: ['AWAITING_PAYMENT', 'PROFESSIONAL_SELECTED'],
      to: 'PAID',
      actorUserId: null,
      note: `Payment of ${formatPKR(payment.amount)} received.`,
    });
  } else {
    await recordProjectNote(tx, booking.projectId, booking.project.status, null, `Payment of ${formatPKR(payment.amount)} received for "${milestone.title}".`);
  }

  const { entries, commission } = captureEntries(milestone.amount, payment.amount, booking.commissionRateBps, booking.professional.userId);
  await tx.commissionRecord.create({
    data: {
      kind: 'SERVICE',
      bookingId: booking.id,
      milestoneId: milestone.id,
      paymentId: payment.id,
      partyUserId: booking.professional.userId,
      grossAmount: commission.grossAmount,
      rateBps: commission.rateBps,
      commissionAmount: commission.commissionAmount,
      netAmount: commission.netAmount,
      status: 'PENDING',
    },
  });
  await postLedgerTransaction(tx, {
    type: 'PAYMENT_CAPTURE',
    paymentId: payment.id,
    description: clip(`Booking ${booking.ref} · ${milestone.title}`, 300),
    occurredAt: paidAt,
    entries,
  });

  if (firstPayment) {
    const title = booking.project.title;
    runAfterCommit(
      'projects.payment.firstPayment',
      () => ledgerExists(payment.id),
      () =>
        sendNotice(booking.professional.userId, {
          type: 'BOOKING_PAYMENT_RECEIVED',
          title: 'Customer paid - schedule the job',
          body: `The customer paid for "${title}". Agree a date with them and schedule the work in the app.`,
          route: `/admin/jobs/${booking.id}`,
          data: { bookingId: booking.id, milestoneId: milestone.id },
          category: 'PROJECTS',
        }),
    );
  }
}

// ---------------------------------------------------------------------------------------------------
// onRefunded
// ---------------------------------------------------------------------------------------------------

async function bookingIdForPayment(tx: Tx, payment: Payment): Promise<string | null> {
  if (payment.purpose === 'BOOKING') return payment.referenceId;
  const milestone = await tx.milestone.findUnique({ where: { id: payment.referenceId }, select: { bookingId: true } });
  return milestone?.bookingId ?? null;
}

/**
 * onRefunded: the payments module already reversed the ledger and adjusted commissions in this transaction.
 * Here: booking + project → REFUNDED when everything collected for the booking is refunded (payout hold
 * released); otherwise a timeline note. Idempotent (conditional transitions).
 */
async function handleRefund(tx: Tx, payment: Payment, refund: Refund): Promise<void> {
  if (payment.refundedAmount >= payment.amount) {
    // Fully refunded payment: nothing is owed on it any more. (The payments module reduces records by the
    // refunded amount; with a platform-funded discount the record's gross is the full service value, so make
    // sure unsettled records end REVERSED rather than keeping a small residual.)
    await tx.commissionRecord.updateMany({
      where: { paymentId: payment.id, status: { not: 'REVERSED' }, settlementId: null },
      data: { status: 'REVERSED', reversedAt: new Date() },
    });
  }
  const bookingId = await bookingIdForPayment(tx, payment);
  if (!bookingId) return;
  const head = await tx.booking.findUnique({ where: { id: bookingId }, select: { projectId: true } });
  if (!head) return;
  await lockProjectRow(tx, head.projectId);
  await lockBookingRow(tx, bookingId);
  const booking = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, include: { milestones: { select: { id: true } } } });
  const paymentWhere = {
    OR: [{ purpose: 'BOOKING' as const, referenceId: booking.id }, { purpose: 'MILESTONE' as const, referenceId: { in: booking.milestones.map((m) => m.id) } }],
  };
  const collected = await tx.payment.aggregate({ where: { ...paymentWhere, status: { in: ['SUCCESSFUL', 'PARTIALLY_REFUNDED', 'REFUNDED'] } }, _sum: { amount: true } });
  const refunds = await tx.refund.findMany({ where: { payment: paymentWhere, OR: [{ status: 'COMPLETED' }, { id: refund.id }] }, select: { id: true, amount: true } });
  const refundedTotal = refunds.reduce((sum, r) => sum + r.amount, 0);
  const collectedTotal = collected._sum.amount ?? 0;
  if (collectedTotal > 0 && refundedTotal >= collectedTotal) {
    await transitionBooking(tx, {
      bookingId: booking.id,
      from: ['REFUND_PENDING', 'DISPUTED', 'CANCELLED', 'CONFIRMED', 'SCHEDULED', 'IN_PROGRESS', 'AWAITING_CUSTOMER_APPROVAL', 'COMPLETED'],
      to: 'REFUNDED',
      data: { payoutHold: false, nextCycleAt: null },
    });
    await transitionProject(tx, {
      projectId: booking.projectId,
      from: ['REFUND_PENDING', 'DISPUTED', 'CANCELLED', 'PAID', 'SCHEDULED', 'IN_PROGRESS', 'AWAITING_CUSTOMER_APPROVAL', 'COMPLETED'],
      to: 'REFUNDED',
      actorUserId: null,
      note: `${formatPKR(refundedTotal)} refunded to the customer.`,
    });
    return;
  }
  const project = await tx.project.findUniqueOrThrow({ where: { id: booking.projectId }, select: { status: true } });
  await recordProjectNote(tx, booking.projectId, project.status, null, `${formatPKR(refund.amount)} refunded to the customer.`);
}

// ---------------------------------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------------------------------

export const bookingPaymentHandler: PaymentPurposeHandler = {
  resolvePayable: resolveBookingPayable,
  async onSucceeded(tx, payment) {
    const booking = await tx.booking.findUnique({ where: { id: payment.referenceId }, select: { id: true } });
    await capturePayment(tx, payment, booking ? { bookingId: booking.id, milestoneId: null } : null);
  },
  async onFailed() {
    // Nothing is reserved for bookings: the booking simply stays payable.
  },
  onRefunded: handleRefund,
};

export const milestonePaymentHandler: PaymentPurposeHandler = {
  resolvePayable: resolveMilestonePayable,
  async onSucceeded(tx, payment) {
    const milestone = await tx.milestone.findUnique({ where: { id: payment.referenceId }, select: { id: true, bookingId: true } });
    await capturePayment(tx, payment, milestone ? { bookingId: milestone.bookingId, milestoneId: milestone.id } : null);
  },
  async onFailed() {
    // Nothing is reserved for milestones: the milestone simply stays payable.
  },
  onRefunded: handleRefund,
};
