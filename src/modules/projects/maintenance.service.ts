/**
 * Projects - background maintenance (run by ./background-jobs.ts; tests call these directly). OWNER: PROJECTS.
 *
 * - invite expiry: legacy invites close after `projects.inviteExpiryDays` (default 7); the Poday Wala team
 *   invite never expires (it only closes when its project closes);
 * - recurring cycles: the next monthly cycle milestone (AWAITING_PAYMENT) is created at `nextCycleAt`;
 * - approval reminders: customers are reminded to approve completed work - completion is NEVER
 *   auto-approved; after `projects.approvalReminderMax` reminders admins are asked to follow up;
 * Quotation expiry lives in ./quotations.service.ts (expireDueQuotations). Every run is idempotent and
 * processes a bounded batch.
 */
import { addMonths } from 'date-fns';

import { prisma } from '../../lib/db';
import { formatPKR } from '../../lib/money';
import { getSetting } from '../../lib/settings';
import { OPEN_FOR_QUOTES, OPEN_INVITE_STATUSES, PROJECT_SETTINGS, RECURRING_ACTIVE_BOOKING_STATUSES } from './constants';
import { HOUSE_INVITE_REASON } from './house-team';
import { notifyAdmins, sendNotice } from './notifications';
import { lockBookingRow, lockProjectRow, recordProjectNote } from './status';

const TX_OPTIONS = { timeout: 20_000, maxWait: 10_000 } as const;
const HOUR_MS = 3_600_000;

/** Closes unanswered invites older than the expiry window (and invites of projects that closed). */
export async function expireStaleInvites(now = new Date()): Promise<number> {
  const days = await getSetting(PROJECT_SETTINGS.inviteExpiryDays.key, PROJECT_SETTINGS.inviteExpiryDays.fallback);
  const cutoff = new Date(now.getTime() - days * 24 * HOUR_MS);
  const stale = await prisma.projectInvite.findMany({
    where: {
      status: { in: [...OPEN_INVITE_STATUSES] },
      OR: [
        { createdAt: { lte: cutoff }, NOT: { matchedReason: HOUSE_INVITE_REASON } },
        { project: { status: { notIn: ['DRAFT', 'SUBMITTED', ...OPEN_FOR_QUOTES] } } },
      ],
    },
    select: { id: true, projectId: true },
    take: 500,
  });
  if (stale.length === 0) return 0;
  const result = await prisma.projectInvite.updateMany({
    where: { id: { in: stale.map((invite) => invite.id) }, status: { in: [...OPEN_INVITE_STATUSES] } },
    data: { status: 'EXPIRED' },
  });
  return result.count;
}

/** Creates the next monthly cycle milestone for recurring bookings whose `nextCycleAt` has arrived. */
export async function createDueRecurringCycles(now = new Date()): Promise<number> {
  const due = await prisma.booking.findMany({
    where: { isRecurring: true, recurringStoppedAt: null, nextCycleAt: { lte: now }, status: { in: [...RECURRING_ACTIVE_BOOKING_STATUSES] } },
    select: { id: true, projectId: true },
    orderBy: { nextCycleAt: 'asc' },
    take: 100,
  });
  let created = 0;
  for (const item of due) {
    const outcome = await prisma.$transaction(async (tx) => {
      await lockProjectRow(tx, item.projectId);
      await lockBookingRow(tx, item.id);
      const booking = await tx.booking.findUniqueOrThrow({
        where: { id: item.id },
        include: { milestones: { orderBy: { sequence: 'asc' } }, project: { select: { title: true, status: true } } },
      });
      if (!booking.isRecurring || booking.recurringStoppedAt || !booking.nextCycleAt || booking.nextCycleAt > now) return null;
      if (!RECURRING_ACTIVE_BOOKING_STATUSES.includes(booking.status)) return null;
      // Do not pile up unpaid months: wait until the previous month is paid.
      if (booking.milestones.some((m) => m.status === 'AWAITING_PAYMENT' || m.status === 'PENDING')) return null;
      const amount = booking.cycleAmount ?? booking.milestones[0]?.amount ?? 0;
      if (amount <= 0) return null;
      const sequence = (booking.milestones.at(-1)?.sequence ?? 0) + 1;
      const cycleStart = booking.nextCycleAt;
      const visits = booking.visitsPerCycle;
      const milestone = await tx.milestone.create({
        data: {
          bookingId: booking.id,
          sequence,
          title: `Month ${sequence}`,
          description: visits ? `${visits} visit${visits === 1 ? '' : 's'} this month` : 'Monthly maintenance',
          amount,
          status: 'AWAITING_PAYMENT',
          dueDate: cycleStart,
          cycleStart,
          cycleEnd: addMonths(cycleStart, 1),
        },
      });
      await tx.booking.update({ where: { id: booking.id }, data: { totalAmount: { increment: amount }, nextCycleAt: addMonths(cycleStart, 1) } });
      await recordProjectNote(tx, booking.projectId, booking.project.status, null, `Month ${sequence} of maintenance is due (${formatPKR(amount)}).`);
      return { booking, milestone };
    }, TX_OPTIONS);
    if (!outcome) continue;
    created += 1;
    await sendNotice(outcome.booking.customerId, {
      type: 'RECURRING_CYCLE_DUE',
      title: `Month ${outcome.milestone.sequence} of maintenance`,
      body: `Pay ${formatPKR(outcome.milestone.amount)} for the next month of "${outcome.booking.project.title}" to keep your visits on schedule.`,
      route: `/booking/${outcome.booking.id}`,
      data: { bookingId: outcome.booking.id, milestoneId: outcome.milestone.id },
      category: 'PAYMENTS',
    });
  }
  return created;
}

/** Reminds customers to approve completed work; escalates to admins after the last reminder. */
export async function sendApprovalReminders(now = new Date()): Promise<number> {
  const afterHours = await getSetting(PROJECT_SETTINGS.approvalReminderAfterHours.key, PROJECT_SETTINGS.approvalReminderAfterHours.fallback);
  const everyHours = await getSetting(PROJECT_SETTINGS.approvalReminderEveryHours.key, PROJECT_SETTINGS.approvalReminderEveryHours.fallback);
  const max = await getSetting(PROJECT_SETTINGS.approvalReminderMax.key, PROJECT_SETTINGS.approvalReminderMax.fallback);
  const candidates = await prisma.booking.findMany({
    where: {
      status: 'AWAITING_CUSTOMER_APPROVAL',
      completedAt: { lte: new Date(now.getTime() - afterHours * HOUR_MS) },
      approvalReminderCount: { lt: max + 1 },
      OR: [{ lastApprovalReminderAt: null }, { lastApprovalReminderAt: { lte: new Date(now.getTime() - everyHours * HOUR_MS) } }],
    },
    select: { id: true, ref: true, customerId: true, approvalReminderCount: true, lastApprovalReminderAt: true, project: { select: { id: true, title: true } } },
    take: 200,
  });
  let sent = 0;
  for (const booking of candidates) {
    const claimed = await prisma.booking.updateMany({
      where: {
        id: booking.id,
        status: 'AWAITING_CUSTOMER_APPROVAL',
        approvalReminderCount: booking.approvalReminderCount,
        lastApprovalReminderAt: booking.lastApprovalReminderAt,
      },
      data: { approvalReminderCount: { increment: 1 }, lastApprovalReminderAt: now },
    });
    if (claimed.count === 0) continue;
    sent += 1;
    if (booking.approvalReminderCount < max) {
      await sendNotice(booking.customerId, {
        type: 'APPROVAL_REMINDER',
        title: 'Please review the completed work',
        body: `Our team marked "${booking.project.title}" as complete. Approve it, or request changes if something is not right.`,
        route: `/booking/${booking.id}`,
        data: { bookingId: booking.id },
      });
    } else {
      await notifyAdmins(['PROJECTS', 'SUPPORT'], {
        type: 'APPROVAL_OVERDUE',
        title: 'Completion not approved',
        body: `Booking ${booking.ref} ("${booking.project.title}") is still waiting for customer approval after ${max} reminders. Please follow up.`,
        route: `/admin/jobs/${booking.id}`,
        data: { bookingId: booking.id, projectId: booking.project.id },
      });
    }
  }
  return sent;
}
