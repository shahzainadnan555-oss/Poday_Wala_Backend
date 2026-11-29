/**
 * Projects - bookings (customer) and jobs (Poday Wala staff): schedule, start, progress, milestones,
 * completion & approval, change requests, cancellation (refund request when paid), recurring stop,
 * calendar. OWNER: PROJECTS.
 *
 * Milestone life cycle: PENDING → AWAITING_PAYMENT → PAID → IN_PROGRESS → SUBMITTED → APPROVED.
 * Milestones are paid in sequence; the next one becomes payable when the previous one is approved (or
 * when our team marks the whole job complete). Completion is never auto-approved.
 */
import { addDays, addMonths } from 'date-fns';

import { prisma, type BookingStatus, type Prisma, type Tx } from '../../lib/db';
import { AppError, badRequest, conflict, notFound } from '../../lib/errors';
import { paginate, type Paginated } from '../../lib/http';
import { formatPKR } from '../../lib/money';
import { assertMediaListOwnedBy } from '../media/service';
import { getHouse } from '../../lib/house';
import { requireCustomerBooking, requireProfessionalBooking } from './access';
import { assertCanWorkOnBooking, teamMemberIdsOf, type StaffActor } from './house-team';
import { CANCELLABLE_BOOKING_STATUSES, PAID_MILESTONE_STATUSES, RECURRING_ACTIVE_BOOKING_STATUSES, UNPAID_MILESTONE_STATUSES } from './constants';
import {
  bookingDetailInclude,
  bookingListInclude,
  formatKarachiDay,
  nextPaymentTarget,
  placeSelect,
  toBookingListItem,
  toCustomerBookingDTO,
  toJobDTO,
  toPlace,
  type BookingListItemDTO,
  type CustomerBookingDTO,
  type JobDTO,
  type PlaceRefDTO,
} from './dto';
import { firstName, sendNotice } from './notifications';
import { bookingHasPaymentInFlight, PAYMENT_IN_PROGRESS_MESSAGE } from './projects.service';
import { startOfKarachiDay } from './quotations.service';
import { requestBookingRefunds } from './refunds';
import { lockBookingRow, lockProjectRow, recordProjectNote, requireBookingTransition, transitionProject } from './status';

const TX_OPTIONS = { timeout: 20_000, maxWait: 10_000 } as const;

// ---------------------------------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------------------------------

async function loadBookingRow(bookingId: string) {
  return prisma.booking.findUniqueOrThrow({ where: { id: bookingId }, include: bookingDetailInclude });
}

async function bookingPayments(bookingId: string, milestoneIds: readonly string[]) {
  return prisma.payment.findMany({
    where: {
      status: { not: 'EXPIRED' },
      OR: [{ purpose: 'BOOKING', referenceId: bookingId }, ...(milestoneIds.length ? [{ purpose: 'MILESTONE' as const, referenceId: { in: [...milestoneIds] } }] : [])],
    },
    select: {
      id: true,
      ref: true,
      purpose: true,
      referenceId: true,
      amount: true,
      method: true,
      status: true,
      paidAt: true,
      refundedAmount: true,
      createdAt: true,
      invoice: { select: { id: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
  });
}

async function conversationIdFor(projectId: string, customerId: string, professionalId: string): Promise<string | null> {
  const conversation = await prisma.conversation.findUnique({
    where: { projectId_customerId_professionalId: { projectId, customerId, professionalId } },
    select: { id: true },
  });
  return conversation?.id ?? null;
}

/** GET /bookings/:id (customer). */
export async function getCustomerBooking(customerId: string, bookingId: string): Promise<CustomerBookingDTO> {
  await requireCustomerBooking(bookingId, customerId);
  const row = await loadBookingRow(bookingId);
  const [payments, conversationId] = await Promise.all([
    bookingPayments(row.id, row.milestones.map((m) => m.id)),
    conversationIdFor(row.projectId, row.customerId, row.professionalId),
  ]);
  return toCustomerBookingDTO(row, payments, conversationId);
}

/** The team profile doing a job (the house team) and the staff member acting for it. */
export interface JobActor {
  professionalId: string;
  actorUserId: string;
}

/** Staff view of one job of `professionalId` (404 when it is not theirs). */
export async function getJobForProfile(professionalId: string, bookingId: string): Promise<JobDTO> {
  await requireProfessionalBooking(bookingId, professionalId);
  const row = await loadBookingRow(bookingId);
  const [payments, conversationId] = await Promise.all([
    bookingPayments(row.id, row.milestones.map((m) => m.id)),
    conversationIdFor(row.projectId, row.customerId, row.professionalId),
  ]);
  return toJobDTO(row, payments, conversationId);
}

/** GET /bookings?status= (mine as customer). */
export async function listCustomerBookings(
  customerId: string,
  query: { page: number; pageSize: number; status?: BookingStatus[] },
): Promise<Paginated<BookingListItemDTO>> {
  const where: Prisma.BookingWhereInput = { customerId, ...(query.status?.length ? { status: { in: query.status } } : {}) };
  return paginate(
    query,
    (args) => prisma.booking.findMany({ where, include: bookingListInclude, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], ...args }),
    () => prisma.booking.count({ where }),
    (row) => toBookingListItem(row, 'CUSTOMER'),
  );
}

/** Staff: house jobs (optionally only those assigned to `teamMemberIds`). GET /admin/my-jobs uses it. */
export async function listHouseJobs(
  query: { page: number; pageSize: number; status?: BookingStatus[] },
  options: { teamMemberIds?: readonly string[] } = {},
): Promise<Paginated<BookingListItemDTO>> {
  const house = await getHouse();
  const where: Prisma.BookingWhereInput = {
    professionalId: house.teamProfileId,
    ...(query.status?.length ? { status: { in: query.status } } : {}),
    ...(options.teamMemberIds ? { assignments: { some: { teamMemberId: { in: [...options.teamMemberIds] } } } } : {}),
  };
  return paginate(
    query,
    (args) =>
      prisma.booking.findMany({
        where,
        include: bookingListInclude,
        orderBy: [{ scheduledStart: { sort: 'asc', nulls: 'last' } }, { updatedAt: 'desc' }, { id: 'desc' }],
        ...args,
      }),
    () => prisma.booking.count({ where }),
    (row) => toBookingListItem(row, 'STAFF'),
  );
}

// ---------------------------------------------------------------------------------------------------
// Completion (shared with support dispute resolution)
// ---------------------------------------------------------------------------------------------------

/** Info needed to notify after a booking completes. */
export interface CompletionOutcome {
  bookingId: string;
  projectId: string;
  title: string;
  customerId: string;
  professionalUserId: string;
}

/**
 * Completes a booking inside `tx` (project + booking rows locked by the caller): milestones APPROVED,
 * booking COMPLETED, commission records EARNED, project COMPLETED, professional completed-jobs +1.
 */
export async function completeBookingInTx(tx: Tx, bookingId: string, actorUserId: string | null, note: string | null, now = new Date()): Promise<CompletionOutcome> {
  const booking = await tx.booking.findUniqueOrThrow({
    where: { id: bookingId },
    select: {
      id: true,
      status: true,
      projectId: true,
      customerId: true,
      completedAt: true,
      isRecurring: true,
      recurringStoppedAt: true,
      professionalId: true,
      professional: { select: { userId: true } },
      project: { select: { title: true } },
    },
  });
  await tx.milestone.updateMany({
    where: { bookingId, status: { in: ['PAID', 'IN_PROGRESS', 'SUBMITTED'] } },
    data: { status: 'APPROVED', approvedAt: now },
  });
  await requireBookingTransition(
    tx,
    {
      bookingId,
      from: ['AWAITING_CUSTOMER_APPROVAL', 'DISPUTED', 'IN_PROGRESS'],
      to: 'COMPLETED',
      data: {
        approvedAt: now,
        completedAt: booking.completedAt ?? now,
        nextCycleAt: null,
        payoutHold: false,
        statusBeforeDispute: null,
        ...(booking.isRecurring && !booking.recurringStoppedAt ? { recurringStoppedAt: now } : {}),
      },
    },
    'This booking cannot be completed right now.',
  );
  await tx.commissionRecord.updateMany({ where: { bookingId, status: 'PENDING' }, data: { status: 'EARNED', earnedAt: now } });
  await tx.professionalProfile.update({ where: { id: booking.professionalId }, data: { completedJobsCount: { increment: 1 } } });
  await transitionProject(tx, {
    projectId: booking.projectId,
    from: ['AWAITING_CUSTOMER_APPROVAL', 'DISPUTED', 'IN_PROGRESS'],
    to: 'COMPLETED',
    actorUserId,
    note,
    data: { completedAt: now, statusBeforeDispute: null },
  });
  return {
    bookingId,
    projectId: booking.projectId,
    title: booking.project.title,
    customerId: booking.customerId,
    professionalUserId: booking.professional.userId,
  };
}

/** Notifications after completion (call after commit). */
export async function notifyCompletion(outcome: CompletionOutcome): Promise<void> {
  await sendNotice(outcome.professionalUserId, {
    type: 'COMPLETION_APPROVED',
    title: 'Job completed',
    body: `The customer approved the completed work on "${outcome.title}". The job is complete.`,
    route: `/admin/jobs/${outcome.bookingId}`,
    data: { bookingId: outcome.bookingId, projectId: outcome.projectId },
  });
  await sendNotice(outcome.customerId, {
    type: 'REVIEW_PROMPT',
    title: 'How did it go?',
    body: `Your project "${outcome.title}" is complete. Please review Poday Wala's service to help other customers.`,
    route: `/review/new?bookingId=${outcome.bookingId}`,
    data: { bookingId: outcome.bookingId, projectId: outcome.projectId },
  });
}

// ---------------------------------------------------------------------------------------------------
// Customer actions
// ---------------------------------------------------------------------------------------------------

async function lockBookingForCustomer(tx: Tx, customerId: string, bookingId: string) {
  const head = await requireCustomerBooking(bookingId, customerId, tx);
  await lockProjectRow(tx, head.projectId);
  await lockBookingRow(tx, bookingId);
  return tx.booking.findUniqueOrThrow({
    where: { id: bookingId },
    include: { milestones: { orderBy: { sequence: 'asc' } }, professional: { select: { userId: true, displayName: true } }, project: { select: { title: true, status: true } } },
  });
}

/** POST /bookings/:id/approve-completion. */
export async function approveCompletion(customerId: string, bookingId: string): Promise<CustomerBookingDTO> {
  const outcome = await prisma.$transaction(async (tx) => {
    const booking = await lockBookingForCustomer(tx, customerId, bookingId);
    if (booking.status === 'COMPLETED') return null;
    if (booking.status !== 'AWAITING_CUSTOMER_APPROVAL') throw conflict('Our team has not marked this job as complete yet.');
    const target = nextPaymentTarget(booking, booking.milestones);
    if (booking.milestones.some((m) => !PAID_MILESTONE_STATUSES.includes(m.status))) {
      throw new AppError('MILESTONE_PAYMENT_DUE', 'Please pay the remaining milestone before approving completion.', {
        statusCode: 409,
        details: { payment: target },
      });
    }
    return completeBookingInTx(tx, bookingId, customerId, 'You approved the completed work.');
  }, TX_OPTIONS);
  if (outcome) await notifyCompletion(outcome);
  return getCustomerBooking(customerId, bookingId);
}

/** POST /bookings/:id/request-changes { note } - back to IN_PROGRESS. */
export async function requestChanges(customerId: string, bookingId: string, note: string): Promise<CustomerBookingDTO> {
  const outcome = await prisma.$transaction(async (tx) => {
    const booking = await lockBookingForCustomer(tx, customerId, bookingId);
    await requireBookingTransition(
      tx,
      { bookingId, from: ['AWAITING_CUSTOMER_APPROVAL'], to: 'IN_PROGRESS', data: { completedAt: null, approvalReminderCount: 0, lastApprovalReminderAt: null } },
      'You can request changes only after our team marks the job as complete.',
    );
    await tx.milestone.updateMany({ where: { bookingId, status: 'SUBMITTED' }, data: { status: 'IN_PROGRESS', submittedAt: null } });
    await transitionProject(tx, {
      projectId: booking.projectId,
      from: ['AWAITING_CUSTOMER_APPROVAL'],
      to: 'IN_PROGRESS',
      actorUserId: customerId,
      note: `Changes requested: ${note}`,
    });
    return booking;
  }, TX_OPTIONS);
  await sendNotice(outcome.professional.userId, {
    type: 'CHANGES_REQUESTED',
    title: 'Changes requested',
    body: `The customer asked for changes on "${outcome.project.title}": ${note}`,
    route: `/admin/jobs/${bookingId}`,
    data: { bookingId, projectId: outcome.projectId },
  });
  return getCustomerBooking(customerId, bookingId);
}

/** POST /milestones/:id/approve (SUBMITTED → APPROVED; the next milestone becomes payable). */
export async function approveMilestone(customerId: string, milestoneId: string): Promise<CustomerBookingDTO> {
  const head = await prisma.milestone.findUnique({ where: { id: milestoneId }, select: { bookingId: true, booking: { select: { customerId: true } } } });
  if (!head || head.booking.customerId !== customerId) throw notFound('Milestone not found.');
  const outcome = await prisma.$transaction(async (tx) => {
    const booking = await lockBookingForCustomer(tx, customerId, head.bookingId);
    const milestone = booking.milestones.find((m) => m.id === milestoneId);
    if (!milestone) throw notFound('Milestone not found.');
    if (milestone.status === 'APPROVED') return null;
    if (milestone.status !== 'SUBMITTED') throw conflict('This milestone has not been submitted for approval yet.');
    if (booking.status !== 'IN_PROGRESS' && booking.status !== 'AWAITING_CUSTOMER_APPROVAL') {
      throw conflict('Milestones cannot be approved while the booking is ' + booking.status.toLowerCase().replace(/_/g, ' ') + '.');
    }
    const now = new Date();
    await tx.milestone.update({ where: { id: milestoneId }, data: { status: 'APPROVED', approvedAt: now } });
    if (booking.isRecurring) {
      // A recurring cycle is a finished unit of work: its commission is earned when the cycle is approved.
      await tx.commissionRecord.updateMany({ where: { milestoneId, status: 'PENDING' }, data: { status: 'EARNED', earnedAt: now } });
    }
    const next = booking.milestones.find((m) => m.sequence === milestone.sequence + 1);
    let paymentDue: { id: string; amount: number; title: string } | null = null;
    if (next?.status === 'PENDING') {
      await tx.milestone.update({ where: { id: next.id }, data: { status: 'AWAITING_PAYMENT' } });
      paymentDue = { id: next.id, amount: next.amount, title: next.title };
    } else if (next?.status === 'PAID' && booking.status === 'IN_PROGRESS') {
      await tx.milestone.update({ where: { id: next.id }, data: { status: 'IN_PROGRESS' } });
    }
    await recordProjectNote(tx, booking.projectId, booking.project.status, customerId, `Milestone approved: ${milestone.title}`);
    return { booking, milestone, paymentDue };
  }, TX_OPTIONS);
  if (outcome) {
    await sendNotice(outcome.booking.professional.userId, {
      type: 'MILESTONE_APPROVED',
      title: 'Milestone approved',
      body: `The customer approved "${outcome.milestone.title}" on "${outcome.booking.project.title}".`,
      route: `/admin/jobs/${outcome.booking.id}`,
      data: { bookingId: outcome.booking.id, milestoneId },
    });
    if (outcome.paymentDue) {
      await sendNotice(customerId, {
        type: 'MILESTONE_PAYMENT_DUE',
        title: 'Next milestone payment due',
        body: `Pay ${formatPKR(outcome.paymentDue.amount)} for "${outcome.paymentDue.title}" so the work can continue.`,
        route: `/booking/${outcome.booking.id}`,
        data: { bookingId: outcome.booking.id, milestoneId: outcome.paymentDue.id },
        category: 'PAYMENTS',
      });
    }
  }
  return getCustomerBooking(customerId, head.bookingId);
}

/**
 * POST /bookings/:id/cancel { reason } - only before work starts. Unpaid → booking & project CANCELLED.
 * Paid → booking & project REFUND_PENDING (payout held) and refund requests through the payments refunds service.
 */
export async function cancelBooking(customerId: string, bookingId: string, reason: string): Promise<CustomerBookingDTO> {
  const outcome = await prisma.$transaction(async (tx) => {
    const booking = await lockBookingForCustomer(tx, customerId, bookingId);
    if (booking.status === 'CANCELLED' || booking.status === 'REFUND_PENDING' || booking.status === 'REFUNDED') {
      if (booking.cancelledAt) return null;
    }
    if (!CANCELLABLE_BOOKING_STATUSES.includes(booking.status)) {
      throw new AppError('BOOKING_NOT_CANCELLABLE', 'Work has already started, so this booking cannot be cancelled. If something is wrong, open a dispute with Poday Wala support.', {
        statusCode: 409,
        details: { supportRoute: `/support/new?bookingId=${bookingId}` },
      });
    }
    if (await bookingHasPaymentInFlight(tx, bookingId, booking.milestones.map((m) => m.id))) {
      throw new AppError('PAYMENT_IN_PROGRESS', PAYMENT_IN_PROGRESS_MESSAGE, { statusCode: 409 });
    }
    const now = new Date();
    const paid = booking.milestones.filter((m) => PAID_MILESTONE_STATUSES.includes(m.status)).reduce((sum, m) => sum + m.amount, 0);
    if (booking.status === 'AWAITING_PAYMENT' && paid === 0) {
      await requireBookingTransition(
        tx,
        { bookingId, from: ['AWAITING_PAYMENT'], to: 'CANCELLED', data: { cancelledAt: now, cancellationReason: reason, nextCycleAt: null } },
        'This booking can no longer be cancelled.',
      );
      await transitionProject(tx, {
        projectId: booking.projectId,
        from: ['AWAITING_PAYMENT', 'PROFESSIONAL_SELECTED'],
        to: 'CANCELLED',
        actorUserId: customerId,
        note: reason,
        data: { cancelledReason: reason, cancelledAt: now },
      });
      return { booking, refundAmount: 0 };
    }
    await requireBookingTransition(
      tx,
      {
        bookingId,
        from: ['CONFIRMED', 'SCHEDULED', 'AWAITING_PAYMENT'],
        to: 'REFUND_PENDING',
        data: { cancelledAt: now, cancellationReason: reason, nextCycleAt: null, payoutHold: true },
      },
      'This booking can no longer be cancelled.',
    );
    await transitionProject(tx, {
      projectId: booking.projectId,
      from: ['PAID', 'SCHEDULED', 'AWAITING_PAYMENT'],
      to: 'REFUND_PENDING',
      actorUserId: customerId,
      note: `Cancelled before work started: ${reason}. A refund of ${formatPKR(paid)} has been requested.`,
      data: { cancelledReason: reason, cancelledAt: now },
    });
    return { booking, refundAmount: paid };
  }, TX_OPTIONS);

  if (outcome) {
    await sendNotice(outcome.booking.professional.userId, {
      type: 'BOOKING_CANCELLED',
      title: 'Booking cancelled',
      body: `The customer cancelled "${outcome.booking.project.title}" before work started.`,
      route: `/admin/jobs/${bookingId}`,
      data: { bookingId, projectId: outcome.booking.projectId },
    });
    if (outcome.refundAmount > 0) {
      await requestBookingRefunds({
        bookingId,
        reason: `Customer cancelled booking ${outcome.booking.ref} before work started: ${reason}`,
        requestedByUserId: customerId,
      });
    }
  }
  return getCustomerBooking(customerId, bookingId);
}

/** Stops future recurring cycles (unpaid future cycles are removed). Returns false when already stopped. */
async function stopRecurringInTx(tx: Tx, bookingId: string, actorUserId: string): Promise<boolean> {
  const booking = await tx.booking.findUniqueOrThrow({
    where: { id: bookingId },
    include: { milestones: { orderBy: { sequence: 'asc' } }, project: { select: { status: true } } },
  });
  if (!booking.isRecurring) throw conflict('This is not a recurring maintenance booking.');
  if (booking.recurringStoppedAt) return false;
  if (!(booking.status === 'AWAITING_PAYMENT' || RECURRING_ACTIVE_BOOKING_STATUSES.includes(booking.status))) {
    throw conflict('Recurring visits for this booking have already ended.');
  }
  const removable = booking.milestones.filter((m) => m.sequence > 1 && UNPAID_MILESTONE_STATUSES.includes(m.status));
  if (removable.length && (await bookingHasPaymentInFlight(tx, bookingId, removable.map((m) => m.id)))) {
    throw new AppError('PAYMENT_IN_PROGRESS', PAYMENT_IN_PROGRESS_MESSAGE, { statusCode: 409 });
  }
  const removedAmount = removable.reduce((sum, m) => sum + m.amount, 0);
  if (removable.length) await tx.milestone.deleteMany({ where: { id: { in: removable.map((m) => m.id) } } });
  await tx.booking.update({
    where: { id: bookingId },
    data: { recurringStoppedAt: new Date(), nextCycleAt: null, totalAmount: { decrement: removedAmount } },
  });
  await recordProjectNote(tx, booking.projectId, booking.project.status, actorUserId, 'Monthly maintenance stopped - no further months will be scheduled.');
  return true;
}

/** POST /bookings/:id/stop-recurring (customer). */
export async function stopRecurringByCustomer(customerId: string, bookingId: string): Promise<CustomerBookingDTO> {
  const outcome = await prisma.$transaction(async (tx) => {
    const booking = await lockBookingForCustomer(tx, customerId, bookingId);
    return (await stopRecurringInTx(tx, bookingId, customerId)) ? booking : null;
  }, TX_OPTIONS);
  if (outcome) {
    await sendNotice(outcome.professional.userId, {
      type: 'RECURRING_STOPPED',
      title: 'Monthly maintenance stopped',
      body: `The customer stopped future months of "${outcome.project.title}". Finish the current month as agreed.`,
      route: `/admin/jobs/${bookingId}`,
      data: { bookingId },
    });
  }
  return getCustomerBooking(customerId, bookingId);
}

// ---------------------------------------------------------------------------------------------------
// Job actions (Poday Wala team, through the staff wrappers below)
// ---------------------------------------------------------------------------------------------------

async function lockJobForPro(tx: Tx, professionalId: string, bookingId: string) {
  const head = await requireProfessionalBooking(bookingId, professionalId, tx);
  await lockProjectRow(tx, head.projectId);
  await lockBookingRow(tx, bookingId);
  return tx.booking.findUniqueOrThrow({
    where: { id: bookingId },
    include: {
      milestones: { orderBy: { sequence: 'asc' } },
      project: { select: { title: true, status: true } },
      professional: { select: { displayName: true } },
      quotation: { select: { milestones: { select: { sequence: true, dueAfterDays: true } } } },
    },
  });
}

/** Staff (house job): schedule (CONFIRMED → SCHEDULED, or reschedule). */
export async function scheduleJob(actor: JobActor, bookingId: string, input: { scheduledStart: Date; scheduledEnd: Date }): Promise<JobDTO> {
  if (input.scheduledStart.getTime() < startOfKarachiDay(new Date()).getTime()) {
    throw badRequest('The start cannot be in the past.', { fields: { scheduledStart: 'Choose today or a later date.' } });
  }
  const outcome = await prisma.$transaction(async (tx) => {
    const booking = await lockJobForPro(tx, actor.professionalId, bookingId);
    const previous = await requireBookingTransition(
      tx,
      { bookingId, from: ['CONFIRMED', 'SCHEDULED'], to: 'SCHEDULED', data: { scheduledStart: input.scheduledStart, scheduledEnd: input.scheduledEnd } },
      booking.status === 'AWAITING_PAYMENT' ? 'The customer has not paid yet. Schedule the job after payment.' : 'This job can no longer be scheduled.',
    );
    // Milestone due dates follow the schedule.
    const offsets = new Map((booking.quotation?.milestones ?? []).map((m) => [m.sequence, m.dueAfterDays]));
    for (const milestone of booking.milestones) {
      if (booking.isRecurring) continue;
      const offset = offsets.get(milestone.sequence);
      if (offset !== undefined && offset !== null) {
        await tx.milestone.update({ where: { id: milestone.id }, data: { dueDate: addDays(input.scheduledStart, offset) } });
      }
    }
    if (booking.isRecurring && booking.milestones.length === 1 && !booking.recurringStoppedAt) {
      const first = booking.milestones[0];
      if (first) {
        await tx.milestone.update({
          where: { id: first.id },
          data: { cycleStart: input.scheduledStart, cycleEnd: addMonths(input.scheduledStart, 1), dueDate: first.dueDate ?? input.scheduledStart },
        });
      }
      await tx.booking.update({ where: { id: bookingId }, data: { nextCycleAt: addMonths(input.scheduledStart, 1) } });
    }
    const when = `${formatKarachiDay(input.scheduledStart)}${formatKarachiDay(input.scheduledEnd) !== formatKarachiDay(input.scheduledStart) ? ` to ${formatKarachiDay(input.scheduledEnd)}` : ''}`;
    if (previous === 'CONFIRMED') {
      await transitionProject(tx, { projectId: booking.projectId, from: ['PAID'], to: 'SCHEDULED', actorUserId: actor.actorUserId, note: `Work scheduled for ${when}.` });
    } else {
      await recordProjectNote(tx, booking.projectId, booking.project.status, actor.actorUserId, `Work rescheduled to ${when}.`);
    }
    return { booking, when, rescheduled: previous === 'SCHEDULED' };
  }, TX_OPTIONS);
  await sendNotice(outcome.booking.customerId, {
    type: 'BOOKING_SCHEDULED',
    title: outcome.rescheduled ? 'Work rescheduled' : 'Work scheduled',
    body: `${outcome.booking.professional.displayName} ${outcome.rescheduled ? 'rescheduled' : 'scheduled'} "${outcome.booking.project.title}" for ${outcome.when}.`,
    route: `/booking/${bookingId}`,
    data: { bookingId },
  });
  return getJobForProfile(actor.professionalId, bookingId);
}

/** Staff (house job): start (CONFIRMED|SCHEDULED → IN_PROGRESS). */
export async function startJob(actor: JobActor, bookingId: string): Promise<JobDTO> {
  const outcome = await prisma.$transaction(async (tx) => {
    const booking = await lockJobForPro(tx, actor.professionalId, bookingId);
    if (booking.status === 'IN_PROGRESS') return null;
    const now = new Date();
    await requireBookingTransition(
      tx,
      {
        bookingId,
        from: ['CONFIRMED', 'SCHEDULED'],
        to: 'IN_PROGRESS',
        data: { startedAt: now, ...(booking.scheduledStart ? {} : { scheduledStart: now }) },
      },
      booking.status === 'AWAITING_PAYMENT' ? 'The customer has not paid yet. Start the job after payment.' : 'This job cannot be started now.',
    );
    const firstPaid = booking.milestones.find((m) => m.status === 'PAID');
    if (firstPaid) await tx.milestone.update({ where: { id: firstPaid.id }, data: { status: 'IN_PROGRESS' } });
    await transitionProject(tx, { projectId: booking.projectId, from: ['PAID', 'SCHEDULED'], to: 'IN_PROGRESS', actorUserId: actor.actorUserId, note: 'Work started.' });
    return booking;
  }, TX_OPTIONS);
  if (outcome) {
    await sendNotice(outcome.customerId, {
      type: 'JOB_STARTED',
      title: 'Work started',
      body: `${outcome.professional.displayName} started work on "${outcome.project.title}".`,
      route: `/booking/${bookingId}`,
      data: { bookingId },
    });
  }
  return getJobForProfile(actor.professionalId, bookingId);
}

/** Staff (house job): progress { title, body, percentComplete?, photoMediaIds? (PROGRESS_PHOTO) }. */
export async function postProgress(
  actor: JobActor,
  bookingId: string,
  input: { title: string; body?: string | undefined; percentComplete?: number | undefined; photoMediaIds: string[] },
): Promise<JobDTO> {
  await requireProfessionalBooking(bookingId, actor.professionalId);
  await assertMediaListOwnedBy(input.photoMediaIds, actor.actorUserId, { kinds: ['PROGRESS_PHOTO'], field: 'photoMediaIds' });
  const outcome = await prisma.$transaction(async (tx) => {
    const booking = await lockJobForPro(tx, actor.professionalId, bookingId);
    if (booking.status !== 'IN_PROGRESS') throw conflict('You can post progress updates while the job is in progress.');
    await tx.progressUpdate.create({
      data: {
        bookingId,
        authorUserId: actor.actorUserId,
        type: 'PROGRESS',
        title: input.title,
        body: input.body ?? null,
        percentComplete: input.percentComplete ?? null,
        photos: { create: input.photoMediaIds.map((mediaId, index) => ({ mediaId, sortOrder: index })) },
      },
    });
    return booking;
  }, TX_OPTIONS);
  await sendNotice(outcome.customerId, {
    type: 'PROGRESS_UPDATE',
    title: 'New progress update',
    body: `${outcome.professional.displayName}: ${input.title}`,
    route: `/booking/${bookingId}`,
    data: { bookingId },
  });
  return getJobForProfile(actor.professionalId, bookingId);
}

/** Staff (house job): milestones/:milestoneId/submit { note? } (PAID|IN_PROGRESS → SUBMITTED, in sequence). */
export async function submitMilestone(actor: JobActor, bookingId: string, milestoneId: string, note: string | undefined): Promise<JobDTO> {
  const outcome = await prisma.$transaction(async (tx) => {
    const booking = await lockJobForPro(tx, actor.professionalId, bookingId);
    const milestone = booking.milestones.find((m) => m.id === milestoneId);
    if (!milestone) throw notFound('Milestone not found.');
    if (milestone.status === 'SUBMITTED') return null;
    if (booking.status !== 'IN_PROGRESS') throw conflict('Start the job before submitting milestones.');
    if (milestone.status !== 'PAID' && milestone.status !== 'IN_PROGRESS') {
      throw conflict(UNPAID_MILESTONE_STATUSES.includes(milestone.status) ? 'This milestone has not been paid yet.' : 'This milestone was already submitted.');
    }
    const earlierOpen = booking.milestones.find((m) => m.sequence < milestone.sequence && m.status !== 'SUBMITTED' && m.status !== 'APPROVED');
    if (earlierOpen) throw conflict(`Submit "${earlierOpen.title}" first.`);
    await tx.milestone.update({ where: { id: milestoneId }, data: { status: 'SUBMITTED', submittedAt: new Date() } });
    await tx.progressUpdate.create({
      data: { bookingId, authorUserId: actor.actorUserId, type: 'PROGRESS', title: `Milestone ready for approval: ${milestone.title}`, body: note ?? null },
    });
    return { booking, milestone };
  }, TX_OPTIONS);
  if (outcome) {
    await sendNotice(outcome.booking.customerId, {
      type: 'MILESTONE_SUBMITTED',
      title: 'Milestone ready for approval',
      body: `${outcome.booking.professional.displayName} finished "${outcome.milestone.title}". Please check the work and approve it.`,
      route: `/booking/${bookingId}`,
      data: { bookingId, milestoneId },
    });
  }
  return getJobForProfile(actor.professionalId, bookingId);
}

/** Staff (house job): complete { summary, photoMediaIds (COMPLETION_PHOTO, ≥ 1) } → AWAITING_CUSTOMER_APPROVAL. */
export async function completeJob(actor: JobActor, bookingId: string, input: { summary: string; photoMediaIds: string[] }): Promise<JobDTO> {
  await requireProfessionalBooking(bookingId, actor.professionalId);
  await assertMediaListOwnedBy(input.photoMediaIds, actor.actorUserId, { kinds: ['COMPLETION_PHOTO'], field: 'photoMediaIds' });
  const outcome = await prisma.$transaction(async (tx) => {
    const booking = await lockJobForPro(tx, actor.professionalId, bookingId);
    if (booking.status === 'AWAITING_CUSTOMER_APPROVAL') return null;
    const now = new Date();
    await requireBookingTransition(
      tx,
      {
        bookingId,
        from: ['IN_PROGRESS'],
        to: 'AWAITING_CUSTOMER_APPROVAL',
        data: {
          completedAt: now,
          approvalReminderCount: 0,
          lastApprovalReminderAt: null,
          ...(booking.isRecurring && !booking.recurringStoppedAt ? { recurringStoppedAt: now, nextCycleAt: null } : {}),
        },
      },
      'Start the job before marking it complete.',
    );
    await tx.milestone.updateMany({ where: { bookingId, status: { in: ['PAID', 'IN_PROGRESS'] } }, data: { status: 'SUBMITTED', submittedAt: now } });
    await tx.milestone.updateMany({ where: { bookingId, status: 'PENDING' }, data: { status: 'AWAITING_PAYMENT' } });
    await tx.progressUpdate.create({
      data: {
        bookingId,
        authorUserId: actor.actorUserId,
        type: 'COMPLETION',
        title: 'Work completed',
        body: input.summary,
        percentComplete: 100,
        photos: { create: input.photoMediaIds.map((mediaId, index) => ({ mediaId, sortOrder: index })) },
      },
    });
    await transitionProject(tx, {
      projectId: booking.projectId,
      from: ['IN_PROGRESS'],
      to: 'AWAITING_CUSTOMER_APPROVAL',
      actorUserId: actor.actorUserId,
      note: 'Poday Wala marked the work as complete.',
    });
    return booking;
  }, TX_OPTIONS);
  if (outcome) {
    await sendNotice(outcome.customerId, {
      type: 'JOB_COMPLETED',
      title: 'Work completed - please review',
      body: `${outcome.professional.displayName} marked "${outcome.project.title}" as complete. Check the work and approve it, or request changes.`,
      route: `/booking/${bookingId}`,
      data: { bookingId },
    });
  }
  return getJobForProfile(actor.professionalId, bookingId);
}

/** Staff (house job): stop-recurring (professional). */
export async function stopRecurringByProfessional(actor: JobActor, bookingId: string): Promise<JobDTO> {
  const outcome = await prisma.$transaction(async (tx) => {
    const booking = await lockJobForPro(tx, actor.professionalId, bookingId);
    return (await stopRecurringInTx(tx, bookingId, actor.actorUserId)) ? booking : null;
  }, TX_OPTIONS);
  if (outcome) {
    await sendNotice(outcome.customerId, {
      type: 'RECURRING_STOPPED',
      title: 'Monthly maintenance ending',
      body: `${outcome.professional.displayName} will not continue "${outcome.project.title}" after the current month.`,
      route: `/booking/${bookingId}`,
      data: { bookingId },
    });
  }
  return getJobForProfile(actor.professionalId, bookingId);
}

// ---------------------------------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------------------------------

/** One calendar entry. */
export interface CalendarItemDTO {
  bookingId: string;
  ref: string;
  title: string;
  status: BookingStatus;
  start: string | null;
  end: string | null;
  city: PlaceRefDTO | null;
  area: PlaceRefDTO | null;
  customerFirstName: string;
  route: string;
}

/** One site visit on the calendar. */
export interface SiteVisitItemDTO {
  projectId: string;
  ref: string;
  title: string;
  at: string;
  note: string | null;
  city: PlaceRefDTO | null;
  area: PlaceRefDTO | null;
  customerFirstName: string;
  route: string;
}

/** Staff: GET /admin/calendar?from&to&teamMemberId (max 92 days; default today + 31 days): jobs + site visits. */
export async function houseCalendar(query: { from?: Date | undefined; to?: Date | undefined; teamMemberId?: string | undefined }) {
  const house = await getHouse();
  const from = query.from ?? startOfKarachiDay(new Date());
  const to = query.to ?? addDays(from, 31);
  if (to.getTime() <= from.getTime()) throw badRequest('The end of the range must be after the start.', { fields: { to: 'Must be after "from".' } });
  if (to.getTime() - from.getTime() > 92 * 86_400_000) throw badRequest('Choose a range of at most 92 days.', { fields: { to: 'At most 92 days after "from".' } });
  const teamFilter: Prisma.BookingWhereInput = query.teamMemberId ? { assignments: { some: { teamMemberId: query.teamMemberId } } } : {};
  const select = {
    id: true,
    ref: true,
    status: true,
    scheduledStart: true,
    scheduledEnd: true,
    project: { select: { title: true, city: { select: placeSelect }, area: { select: placeSelect } } },
    customer: { select: { name: true } },
    assignments: { select: { isLead: true, teamMember: { select: { id: true, name: true } } } },
  } satisfies Prisma.BookingSelect;
  const [scheduled, unscheduled, visits] = await Promise.all([
    prisma.booking.findMany({
      where: {
        professionalId: house.teamProfileId,
        ...teamFilter,
        status: { in: ['SCHEDULED', 'IN_PROGRESS', 'AWAITING_CUSTOMER_APPROVAL', 'CONFIRMED'] },
        scheduledStart: { not: null, lte: to },
        OR: [{ scheduledEnd: { gte: from } }, { scheduledEnd: null, scheduledStart: { gte: from } }],
      },
      select,
      orderBy: { scheduledStart: 'asc' },
      take: 500,
    }),
    prisma.booking.findMany({ where: { professionalId: house.teamProfileId, ...teamFilter, status: 'CONFIRMED', scheduledStart: null }, select, orderBy: { createdAt: 'asc' }, take: 100 }),
    query.teamMemberId
      ? Promise.resolve([])
      : prisma.project.findMany({
          where: { siteVisitAt: { gte: from, lte: to }, status: { notIn: ['DRAFT', 'CANCELLED', 'COMPLETED', 'REFUNDED'] } },
          select: { id: true, ref: true, title: true, siteVisitAt: true, siteVisitNote: true, city: { select: placeSelect }, area: { select: placeSelect }, customer: { select: { name: true } } },
          orderBy: { siteVisitAt: 'asc' },
          take: 300,
        }),
  ]);
  const map = (row: (typeof scheduled)[number]) => ({
    bookingId: row.id,
    ref: row.ref,
    title: row.project.title,
    status: row.status,
    start: row.scheduledStart?.toISOString() ?? null,
    end: row.scheduledEnd?.toISOString() ?? null,
    city: toPlace(row.project.city),
    area: toPlace(row.project.area),
    customerFirstName: firstName(row.customer.name),
    team: row.assignments.map((a) => ({ id: a.teamMember.id, name: a.teamMember.name, isLead: a.isLead })),
    route: `/admin/jobs/${row.id}`,
  });
  const siteVisits: SiteVisitItemDTO[] = visits.map((v) => ({
    projectId: v.id,
    ref: v.ref,
    title: v.title,
    at: (v.siteVisitAt as Date).toISOString(),
    note: v.siteVisitNote,
    city: toPlace(v.city),
    area: toPlace(v.area),
    customerFirstName: firstName(v.customer.name),
    route: `/admin/requests/${v.id}`,
  }));
  return { from: from.toISOString(), to: to.toISOString(), items: scheduled.map(map), unscheduled: unscheduled.map(map), siteVisits };
}

// ---------------------------------------------------------------------------------------------------
// Staff wrappers (house team; FIELD_TEAM may act only on assigned jobs)
// ---------------------------------------------------------------------------------------------------

async function houseJobActor(staff: StaffActor, bookingId: string): Promise<JobActor> {
  await assertCanWorkOnBooking(staff, bookingId);
  return { professionalId: (await getHouse()).teamProfileId, actorUserId: staff.id };
}

/** Staff: schedule / reschedule (PROJECTS only - checked by the route). */
export async function scheduleHouseJob(staff: StaffActor, bookingId: string, input: { scheduledStart: Date; scheduledEnd: Date }): Promise<JobDTO> {
  return scheduleJob(await houseJobActor(staff, bookingId), bookingId, input);
}
/** Staff / assigned field team: start the job. */
export async function startHouseJob(staff: StaffActor, bookingId: string): Promise<JobDTO> {
  return startJob(await houseJobActor(staff, bookingId), bookingId);
}
/** Staff / assigned field team: progress update with PROGRESS_PHOTO media uploaded by the same staff user. */
export async function postHouseProgress(staff: StaffActor, bookingId: string, input: { title: string; body?: string | undefined; percentComplete?: number | undefined; photoMediaIds: string[] }): Promise<JobDTO> {
  return postProgress(await houseJobActor(staff, bookingId), bookingId, input);
}
/** Staff / assigned field team: submit a milestone for approval. */
export async function submitHouseMilestone(staff: StaffActor, bookingId: string, milestoneId: string, note: string | undefined): Promise<JobDTO> {
  return submitMilestone(await houseJobActor(staff, bookingId), bookingId, milestoneId, note);
}
/** Staff / assigned field team: mark the work complete (COMPLETION_PHOTO media). */
export async function completeHouseJob(staff: StaffActor, bookingId: string, input: { summary: string; photoMediaIds: string[] }): Promise<JobDTO> {
  return completeJob(await houseJobActor(staff, bookingId), bookingId, input);
}
/** Staff: stop future monthly cycles. */
export async function stopHouseRecurring(staff: StaffActor, bookingId: string): Promise<JobDTO> {
  return stopRecurringByProfessional(await houseJobActor(staff, bookingId), bookingId);
}
/** Staff / assigned field team: one house job. */
export async function getHouseJob(staff: StaffActor, bookingId: string): Promise<JobDTO> {
  await assertCanWorkOnBooking(staff, bookingId);
  return getJobForProfile((await getHouse()).teamProfileId, bookingId);
}
/** The caller's assigned jobs (GET /admin/my-jobs). */
export async function listMyHouseJobs(staffUserId: string, query: { page: number; pageSize: number; status?: BookingStatus[] }): Promise<Paginated<BookingListItemDTO>> {
  return listHouseJobs(query, { teamMemberIds: await teamMemberIdsOf(staffUserId) });
}
