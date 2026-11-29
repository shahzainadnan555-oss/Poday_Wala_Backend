/**
 * Support - complaints & disputes. OWNER: PROJECTS.
 *
 * - Anyone signed in can raise a COMPLAINT (optionally about something they are involved in).
 * - A DISPUTE must concern a booking, order, project or payment the user is a party to. A booking
 *   dispute sets booking + project DISPUTED (previous status remembered) and puts the booking's payout
 *   on hold (Booking.payoutHold + Complaint.payoutHold) so finance does not settle it.
 * - Both parties (raiser and the user it is against) can read the case and reply; internal admin notes
 *   are never shown.
 * - Admin resolution endpoints belong to the ADMIN slice: they call {@link resolveComplaint},
 *   {@link addSupportReply} and {@link setComplaintStatus} exported here.
 */
import { prisma, type BookingStatus, type ComplaintStatus, type Prisma, type ProjectStatus, type ResolutionType, type Tx } from '../../lib/db';
import { audit, type AuditRequestLike } from '../../lib/audit';
import { AppError, badRequest, conflict, notFound } from '../../lib/errors';
import { paginate, type Paginated } from '../../lib/http';
import { findHouseUserId, isHouseUser } from '../../lib/house';
import { withUniqueRef } from '../../lib/refs';
import { getSetting } from '../../lib/settings';
import { assertMediaListOwnedBy } from '../media/service';
import { completeBookingInTx, notifyCompletion, type CompletionOutcome } from '../projects/bookings.service';
import { DISPUTABLE_BOOKING_STATUSES } from '../projects/constants';
import { requestBookingRefunds } from '../projects/refunds';
import { notifyAdmins, sendNotice, sendNoticeMany } from '../projects/notifications';
import { lockBookingRow, lockProjectRow, transitionBooking, transitionProject } from '../projects/status';
import {
  adminComplaintInclude,
  adminComplaintMessageSelect,
  complaintInclude,
  toAdminComplaintDetail,
  toAdminComplaintSummary,
  toComplaintDetail,
  toComplaintSummary,
  type AdminComplaintDetailDTO,
  type AdminComplaintSummaryDTO,
  type ComplaintDetailDTO,
  type ComplaintMediaRow,
  type ComplaintSummaryDTO,
} from './dto';
import { COMPLAINT_CATEGORIES, type AdminComplaintListQuery, type CreateComplaintInput } from './schemas';

const TX_OPTIONS = { timeout: 20_000, maxWait: 10_000 } as const;
const OPEN_COMPLAINT_STATUSES: readonly ComplaintStatus[] = ['OPEN', 'IN_REVIEW', 'AWAITING_USER'];
const DISPUTABLE_ORDER_STATUSES = ['PAID', 'CONFIRMED', 'PROCESSING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'COMPLETED'] as const;
/** Days after completion during which a booking can still be disputed. */
const DISPUTE_WINDOW = { key: 'support.disputeWindowDays', fallback: 30 } as const;

/** Booking status → the matching project status (used when a dispute ends). */
const PROJECT_STATUS_FOR_BOOKING: Partial<Record<BookingStatus, ProjectStatus>> = {
  CONFIRMED: 'PAID',
  SCHEDULED: 'SCHEDULED',
  IN_PROGRESS: 'IN_PROGRESS',
  AWAITING_CUSTOMER_APPROVAL: 'AWAITING_CUSTOMER_APPROVAL',
  COMPLETED: 'COMPLETED',
  REFUND_PENDING: 'REFUND_PENDING',
  REFUNDED: 'REFUNDED',
  CANCELLED: 'CANCELLED',
};

async function loadComplaintDetail(complaintId: string, viewerId: string): Promise<ComplaintDetailDTO> {
  const row = await prisma.complaint.findUniqueOrThrow({ where: { id: complaintId }, include: complaintInclude });
  const ids = [...new Set(row.messages.flatMap((m) => m.attachmentMediaIds))];
  const media = ids.length
    ? await prisma.mediaAsset.findMany({ where: { id: { in: ids } }, select: { id: true, storageKey: true, visibility: true, width: true, height: true } })
    : [];
  return toComplaintDetail(row, viewerId, new Map<string, ComplaintMediaRow>(media.map((m) => [m.id, m])));
}

/** What a complaint is about, after checking the user is a party to it. */
interface ResolvedSubject {
  projectId: string | null;
  bookingId: string | null;
  orderId: string | null;
  paymentId: string | null;
  againstUserId: string | null;
}

async function resolveSubject(userId: string, input: CreateComplaintInput): Promise<ResolvedSubject> {
  const empty: ResolvedSubject = { projectId: null, bookingId: null, orderId: null, paymentId: null, againstUserId: null };
  const fromBooking = async (bookingId: string, extra: Partial<ResolvedSubject> = {}): Promise<ResolvedSubject> => {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: { id: true, projectId: true, customerId: true, professional: { select: { userId: true } } },
    });
    if (!booking) throw notFound('Booking not found.');
    if (booking.customerId === userId) return { ...empty, ...extra, projectId: booking.projectId, bookingId: booking.id, againstUserId: booking.professional.userId };
    if (booking.professional.userId === userId) return { ...empty, ...extra, projectId: booking.projectId, bookingId: booking.id, againstUserId: booking.customerId };
    throw notFound('Booking not found.');
  };

  if (input.bookingId) return fromBooking(input.bookingId);
  if (input.projectId) {
    const project = await prisma.project.findUnique({ where: { id: input.projectId }, select: { id: true, customerId: true, booking: { select: { id: true } } } });
    if (!project) throw notFound('Project not found.');
    if (project.booking) {
      try {
        return await fromBooking(project.booking.id);
      } catch {
        // Not a party to the booking: fall through to the invite/quotation check below.
      }
    }
    if (project.customerId === userId) return { ...empty, projectId: project.id };
    const profile = await prisma.professionalProfile.findUnique({ where: { userId }, select: { id: true } });
    const involved =
      profile &&
      ((await prisma.projectInvite.count({ where: { projectId: project.id, professionalId: profile.id } })) > 0 ||
        (await prisma.quotation.count({ where: { projectId: project.id, professionalId: profile.id } })) > 0);
    if (!involved) throw notFound('Project not found.');
    return { ...empty, projectId: project.id, againstUserId: project.customerId };
  }
  if (input.orderId) {
    const order = await prisma.order.findUnique({ where: { id: input.orderId }, select: { id: true, customerId: true, supplier: { select: { userId: true } } } });
    if (!order) throw notFound('Order not found.');
    if (order.customerId === userId) return { ...empty, orderId: order.id, againstUserId: order.supplier.userId };
    if (order.supplier.userId === userId) return { ...empty, orderId: order.id, againstUserId: order.customerId };
    throw notFound('Order not found.');
  }
  if (input.paymentId) {
    const payment = await prisma.payment.findUnique({ where: { id: input.paymentId }, select: { id: true, payerUserId: true, purpose: true, referenceId: true } });
    if (!payment || payment.payerUserId !== userId) throw notFound('Payment not found.');
    if (payment.purpose === 'BOOKING' || payment.purpose === 'MILESTONE') {
      const bookingId =
        payment.purpose === 'BOOKING'
          ? payment.referenceId
          : ((await prisma.milestone.findUnique({ where: { id: payment.referenceId }, select: { bookingId: true } }))?.bookingId ?? null);
      if (bookingId) return fromBooking(bookingId, { paymentId: payment.id });
    }
    return { ...empty, paymentId: payment.id };
  }
  return empty;
}

/** POST /support/complaints. */
export async function createComplaint(userId: string, input: CreateComplaintInput): Promise<ComplaintDetailDTO> {
  const subject = await resolveSubject(userId, input);
  await assertMediaListOwnedBy(input.attachmentMediaIds, userId, { kinds: ['CHAT_ATTACHMENT'], field: 'attachmentMediaIds' });
  const isDispute = input.type === 'DISPUTE';

  if (isDispute && !subject.bookingId && !subject.orderId && !subject.paymentId) {
    throw badRequest('Disputes are for paid bookings, orders or payments. Send a complaint instead.', {
      fields: { type: 'A dispute needs a paid booking, order or payment.' },
    });
  }
  if (isDispute && subject.orderId && !subject.bookingId) {
    const order = await prisma.order.findUniqueOrThrow({ where: { id: subject.orderId }, select: { status: true } });
    if (!(DISPUTABLE_ORDER_STATUSES as readonly string[]).includes(order.status)) throw conflict('This order cannot be disputed. Send a complaint instead.');
    const open = await prisma.complaint.count({ where: { orderId: subject.orderId, type: 'DISPUTE', status: { in: [...OPEN_COMPLAINT_STATUSES] } } });
    if (open > 0) throw conflict('A dispute is already open for this order.');
  }
  if (isDispute && subject.paymentId && !subject.bookingId) {
    const payment = await prisma.payment.findUniqueOrThrow({ where: { id: subject.paymentId }, select: { status: true } });
    if (payment.status !== 'SUCCESSFUL' && payment.status !== 'PARTIALLY_REFUNDED') throw conflict('Only successful payments can be disputed.');
  }
  const windowDays = await getSetting(DISPUTE_WINDOW.key, DISPUTE_WINDOW.fallback);

  const result = await prisma.$transaction(async (tx) => {
    if (isDispute && subject.bookingId && subject.projectId) {
      await lockProjectRow(tx, subject.projectId);
      await lockBookingRow(tx, subject.bookingId);
      const booking = await tx.booking.findUniqueOrThrow({ where: { id: subject.bookingId }, select: { status: true, approvedAt: true, ref: true } });
      const project = await tx.project.findUniqueOrThrow({ where: { id: subject.projectId }, select: { status: true } });
      if (booking.status === 'DISPUTED') throw conflict('A dispute is already open for this booking.');
      if (!DISPUTABLE_BOOKING_STATUSES.includes(booking.status)) {
        throw new AppError(
          'NOT_DISPUTABLE',
          booking.status === 'AWAITING_PAYMENT' ? 'Nothing has been paid for this booking yet. You can cancel it instead.' : 'This booking can no longer be disputed. Send a complaint instead.',
          { statusCode: 409 },
        );
      }
      if (booking.status === 'COMPLETED' && booking.approvedAt && booking.approvedAt.getTime() < Date.now() - windowDays * 86_400_000) {
        throw new AppError('NOT_DISPUTABLE', `Disputes can be opened up to ${windowDays} days after completion. Send a complaint instead.`, { statusCode: 409 });
      }
      await transitionBooking(tx, {
        bookingId: subject.bookingId,
        from: DISPUTABLE_BOOKING_STATUSES,
        to: 'DISPUTED',
        data: { statusBeforeDispute: booking.status, payoutHold: true },
      });
      await transitionProject(tx, {
        projectId: subject.projectId,
        from: ['PAID', 'SCHEDULED', 'IN_PROGRESS', 'AWAITING_CUSTOMER_APPROVAL', 'COMPLETED', 'REFUND_PENDING'],
        to: 'DISPUTED',
        actorUserId: userId,
        note: `Dispute opened: ${input.subject}`,
        data: { statusBeforeDispute: project.status },
      });
    }
    const complaint = await withUniqueRef('CMP', (ref) =>
      tx.complaint.create({
        data: {
          ref,
          raisedByUserId: userId,
          againstUserId: subject.againstUserId,
          type: input.type,
          category: input.category,
          subject: input.subject,
          description: input.description,
          projectId: subject.projectId,
          bookingId: subject.bookingId,
          orderId: subject.orderId,
          paymentId: subject.paymentId,
          status: 'OPEN',
          payoutHold: isDispute,
          messages: { create: { authorUserId: userId, body: input.description, attachmentMediaIds: input.attachmentMediaIds } },
        },
        select: { id: true, ref: true },
      }),
    );
    return complaint;
  }, TX_OPTIONS);

  const categoryLabel = COMPLAINT_CATEGORIES[input.category];
  await notifyAdmins(['SUPPORT'], {
    type: isDispute ? 'DISPUTE_OPENED' : 'COMPLAINT_CREATED',
    title: isDispute ? `New dispute ${result.ref}` : `New complaint ${result.ref}`,
    body: `${categoryLabel}: ${input.subject}`,
    route: `/admin/support/${result.id}`,
    data: { complaintId: result.id },
    category: 'ACCOUNT',
  });
  // SINGLE-VENDOR: the other party is usually the internal Poday Wala account, which nobody reads.
  if (isDispute && subject.againstUserId && !(await isHouseUser(subject.againstUserId))) {
    await sendNotice(subject.againstUserId, {
      type: 'DISPUTE_OPENED',
      title: 'A dispute was opened',
      body: `A dispute (${result.ref}) was opened about your ${subject.bookingId ? 'booking' : subject.orderId ? 'order' : 'payment'}. Our team reviews it and may contact you. You can add your side in the case.`,
      route: `/support/${result.id}`,
      data: { complaintId: result.id },
      category: 'ACCOUNT',
    });
  }
  return loadComplaintDetail(result.id, userId);
}

/** GET /support/complaints - cases I raised or that were raised about me. */
export async function listComplaints(userId: string, query: { page: number; pageSize: number; status?: ComplaintStatus[] }): Promise<Paginated<ComplaintSummaryDTO>> {
  const where = {
    OR: [{ raisedByUserId: userId }, { againstUserId: userId, type: 'DISPUTE' as const }],
    ...(query.status?.length ? { status: { in: query.status } } : {}),
  };
  return paginate(
    query,
    (args) => prisma.complaint.findMany({ where, include: complaintInclude, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], ...args }),
    () => prisma.complaint.count({ where }),
    (row) => toComplaintSummary(row, userId),
  );
}

async function requireComplaintParty(userId: string, complaintId: string) {
  const complaint = await prisma.complaint.findFirst({
    where: { id: complaintId, OR: [{ raisedByUserId: userId }, { againstUserId: userId, type: 'DISPUTE' }] },
    select: { id: true, ref: true, status: true, raisedByUserId: true, againstUserId: true, assignedAdminId: true, subject: true },
  });
  if (!complaint) throw notFound('Support request not found.');
  return complaint;
}

/** GET /support/complaints/:id (non-internal messages only). */
export async function getComplaint(userId: string, complaintId: string): Promise<ComplaintDetailDTO> {
  await requireComplaintParty(userId, complaintId);
  return loadComplaintDetail(complaintId, userId);
}

/** POST /support/complaints/:id/messages { body, attachmentMediaIds? }. */
export async function addComplaintMessage(userId: string, complaintId: string, input: { body: string; attachmentMediaIds: string[] }): Promise<ComplaintDetailDTO> {
  const complaint = await requireComplaintParty(userId, complaintId);
  if (complaint.status === 'RESOLVED' || complaint.status === 'REJECTED') {
    throw conflict('This case is closed. Open a new support request if you still need help.');
  }
  await assertMediaListOwnedBy(input.attachmentMediaIds, userId, { kinds: ['CHAT_ATTACHMENT'], field: 'attachmentMediaIds' });
  await prisma.$transaction(async (tx) => {
    await tx.complaintMessage.create({ data: { complaintId, authorUserId: userId, body: input.body, attachmentMediaIds: input.attachmentMediaIds } });
    await tx.complaint.updateMany({
      where: { id: complaintId, status: 'AWAITING_USER' },
      data: { status: 'IN_REVIEW' },
    });
    await tx.complaint.update({ where: { id: complaintId }, data: { updatedAt: new Date() } });
  });
  const notice = {
    type: 'COMPLAINT_REPLY' as const,
    title: `New reply on ${complaint.ref}`,
    body: input.body.length > 160 ? `${input.body.slice(0, 159)}…` : input.body,
    route: `/admin/support/${complaintId}`,
    data: { complaintId },
    category: 'ACCOUNT' as const,
  };
  if (complaint.assignedAdminId) await sendNotice(complaint.assignedAdminId, notice);
  else await notifyAdmins(['SUPPORT'], notice);
  return loadComplaintDetail(complaintId, userId);
}

// ---------------------------------------------------------------------------------------------------
// Admin service functions (called by the ADMIN slice's /api/v1/admin routes)
// ---------------------------------------------------------------------------------------------------

/** What happens to a disputed booking when its dispute is resolved. */
export type DisputeBookingOutcome =
  /** Back to the status it had when the dispute was opened (default for NO_ACTION, WARNING, PARTIAL_REFUND, OTHER). */
  | 'RESTORE'
  /** Work must be redone: booking & project IN_PROGRESS, submitted milestones reopened (default for REWORK). */
  | 'IN_PROGRESS'
  /** The work is accepted: completion is applied (commission EARNED, project COMPLETED). */
  | 'COMPLETED'
  /** Money goes back: booking & project REFUND_PENDING, payout stays held (default for FULL_REFUND). */
  | 'REFUND_PENDING';

/** Input of {@link resolveComplaint}. */
export interface ResolveComplaintInput {
  complaintId: string;
  /** The admin resolving it (needs SUPPORT permission - checked by the ADMIN route). */
  actorUserId: string;
  outcome: 'RESOLVED' | 'REJECTED';
  /** Required when outcome is RESOLVED. */
  resolutionType?: ResolutionType;
  /** Shown to both parties (also posted as a message in the case). */
  resolution: string;
  /** Refund already created through the payments refunds service for this resolution. When omitted and the
   * booking outcome is REFUND_PENDING (FULL_REFUND), refund requests are opened automatically. */
  refundId?: string | null;
  /** Override for a disputed booking (default derived from resolutionType). */
  bookingOutcome?: DisputeBookingOutcome;
  /** Admin request (audit IP / user agent). */
  req?: AuditRequestLike | null;
}

/** Statuses an admin may set while a case is being handled. */
export async function setComplaintStatus(input: { complaintId: string; actorUserId: string; status: 'IN_REVIEW' | 'AWAITING_USER'; assignToSelf?: boolean; req?: AuditRequestLike | null }): Promise<void> {
  const complaint = await prisma.complaint.findUnique({ where: { id: input.complaintId }, select: { id: true, status: true, assignedAdminId: true } });
  if (!complaint) throw notFound('Support request not found.');
  if (!OPEN_COMPLAINT_STATUSES.includes(complaint.status)) throw conflict('This case is already closed.');
  await prisma.$transaction(async (tx) => {
    await tx.complaint.update({
      where: { id: input.complaintId },
      data: { status: input.status, ...(input.assignToSelf ? { assignedAdminId: input.actorUserId } : {}) },
    });
    await audit(
      {
        actorUserId: input.actorUserId,
        action: 'admin.support.complaint.status',
        entityType: 'Complaint',
        entityId: input.complaintId,
        before: { status: complaint.status, assignedAdminId: complaint.assignedAdminId },
        after: { status: input.status, assignedAdminId: input.assignToSelf ? input.actorUserId : complaint.assignedAdminId },
        req: input.req ?? null,
      },
      tx,
    );
  });
}

/** Adds a support reply (isInternal = admin-only note), writes the audit row and notifies the parties for public replies. */
export async function addSupportReply(input: {
  complaintId: string;
  authorUserId: string;
  body: string;
  isInternal?: boolean;
  attachmentMediaIds?: string[];
  awaitUser?: boolean;
  req?: AuditRequestLike | null;
}): Promise<void> {
  const complaint = await prisma.complaint.findUnique({ where: { id: input.complaintId }, select: { id: true, ref: true, status: true, raisedByUserId: true, againstUserId: true, type: true } });
  if (!complaint) throw notFound('Support request not found.');
  const attachments = input.attachmentMediaIds ?? [];
  if (attachments.length) await assertMediaListOwnedBy(attachments, input.authorUserId, { kinds: ['CHAT_ATTACHMENT'], field: 'attachmentMediaIds' });
  await prisma.$transaction(async (tx) => {
    const message = await tx.complaintMessage.create({
      data: { complaintId: complaint.id, authorUserId: input.authorUserId, body: input.body, attachmentMediaIds: attachments, isInternal: input.isInternal ?? false },
      select: { id: true },
    });
    let statusAfter = complaint.status;
    if (!input.isInternal && OPEN_COMPLAINT_STATUSES.includes(complaint.status)) {
      statusAfter = input.awaitUser ? 'AWAITING_USER' : 'IN_REVIEW';
      await tx.complaint.update({ where: { id: complaint.id }, data: { status: statusAfter, assignedAdminId: input.authorUserId } });
    } else {
      await tx.complaint.update({ where: { id: complaint.id }, data: { updatedAt: new Date() } });
    }
    await audit(
      {
        actorUserId: input.authorUserId,
        action: 'admin.support.complaint.reply',
        entityType: 'Complaint',
        entityId: complaint.id,
        before: { status: complaint.status },
        after: { status: statusAfter, messageId: message.id, isInternal: input.isInternal ?? false, attachments: attachments.length },
        req: input.req ?? null,
      },
      tx,
    );
  });
  if (!input.isInternal) {
    const recipients = [complaint.raisedByUserId, ...(complaint.type === 'DISPUTE' && complaint.againstUserId ? [complaint.againstUserId] : [])];
    await sendNoticeMany(recipients, {
      type: 'COMPLAINT_REPLY',
      title: `Poday Wala support replied (${complaint.ref})`,
      body: input.body.length > 160 ? `${input.body.slice(0, 159)}…` : input.body,
      route: `/support/${complaint.id}`,
      data: { complaintId: complaint.id },
      category: 'ACCOUNT',
    });
  }
}

function defaultBookingOutcome(type: ResolutionType | undefined): DisputeBookingOutcome {
  if (type === 'FULL_REFUND') return 'REFUND_PENDING';
  if (type === 'REWORK') return 'IN_PROGRESS';
  return 'RESTORE';
}

async function settleDisputedBooking(tx: Tx, bookingId: string, actorUserId: string, outcome: DisputeBookingOutcome, note: string): Promise<CompletionOutcome | null> {
  const booking = await tx.booking.findUniqueOrThrow({
    where: { id: bookingId },
    select: { id: true, status: true, projectId: true, statusBeforeDispute: true, project: { select: { statusBeforeDispute: true } } },
  });
  if (booking.status !== 'DISPUTED') return null;
  const otherOpen = await tx.complaint.count({ where: { bookingId, type: 'DISPUTE', status: { in: [...OPEN_COMPLAINT_STATUSES] } } });
  if (otherOpen > 0) return null;
  if (outcome === 'COMPLETED') return completeBookingInTx(tx, bookingId, actorUserId, note);

  let bookingStatus: BookingStatus;
  if (outcome === 'REFUND_PENDING') bookingStatus = 'REFUND_PENDING';
  else if (outcome === 'IN_PROGRESS') bookingStatus = 'IN_PROGRESS';
  else bookingStatus = booking.statusBeforeDispute ?? 'IN_PROGRESS';
  const projectStatus: ProjectStatus =
    outcome === 'RESTORE' && booking.project.statusBeforeDispute ? booking.project.statusBeforeDispute : (PROJECT_STATUS_FOR_BOOKING[bookingStatus] ?? 'IN_PROGRESS');

  await transitionBooking(tx, {
    bookingId,
    from: ['DISPUTED'],
    to: bookingStatus,
    data: {
      statusBeforeDispute: null,
      payoutHold: bookingStatus === 'REFUND_PENDING',
      ...(bookingStatus === 'IN_PROGRESS' ? { completedAt: null, approvalReminderCount: 0, lastApprovalReminderAt: null } : {}),
    },
  });
  if (bookingStatus === 'IN_PROGRESS') {
    await tx.milestone.updateMany({ where: { bookingId, status: 'SUBMITTED' }, data: { status: 'IN_PROGRESS', submittedAt: null } });
  }
  await transitionProject(tx, { projectId: booking.projectId, from: ['DISPUTED'], to: projectStatus, actorUserId, note, data: { statusBeforeDispute: null } });
  return null;
}

/**
 * Resolves (or rejects) a complaint/dispute - for the ADMIN slice. Posts the resolution as a message,
 * ends the booking dispute (restoring/advancing the booking and project), releases or keeps the payout
 * hold, writes an audit entry and notifies both parties.
 */
export async function resolveComplaint(input: ResolveComplaintInput): Promise<ComplaintDetailDTO> {
  if (input.outcome === 'RESOLVED' && !input.resolutionType) {
    throw badRequest('Choose a resolution type.', { fields: { resolutionType: 'Required when resolving.' } });
  }
  const resolution = input.resolution.trim();
  if (resolution.length < 3) throw badRequest('Write a short resolution for the customer.', { fields: { resolution: 'Required.' } });
  const head = await prisma.complaint.findUnique({ where: { id: input.complaintId }, select: { bookingId: true, projectId: true } });
  if (!head) throw notFound('Support request not found.');
  if (input.refundId) {
    const refund = await prisma.refund.findUnique({ where: { id: input.refundId }, select: { id: true } });
    if (!refund) throw badRequest('Refund not found.', { fields: { refundId: 'Refund not found.' } });
  }

  const outcome = await prisma.$transaction(async (tx) => {
    if (head.bookingId && head.projectId) {
      await lockProjectRow(tx, head.projectId);
      await lockBookingRow(tx, head.bookingId);
    }
    const complaint = await tx.complaint.findUniqueOrThrow({ where: { id: input.complaintId } });
    if (!OPEN_COMPLAINT_STATUSES.includes(complaint.status)) throw conflict('This case is already closed.');
    const now = new Date();
    const keepHold = input.outcome === 'RESOLVED' && (input.bookingOutcome ?? defaultBookingOutcome(input.resolutionType)) === 'REFUND_PENDING';
    await tx.complaint.update({
      where: { id: complaint.id },
      data: {
        status: input.outcome,
        resolution,
        resolutionType: input.outcome === 'RESOLVED' ? (input.resolutionType ?? null) : null,
        refundId: input.refundId ?? null,
        resolvedAt: now,
        assignedAdminId: complaint.assignedAdminId ?? input.actorUserId,
        payoutHold: complaint.type === 'DISPUTE' ? keepHold : false,
      },
    });
    await tx.complaintMessage.create({ data: { complaintId: complaint.id, authorUserId: input.actorUserId, body: resolution, isInternal: false } });
    let completion: CompletionOutcome | null = null;
    let refundBookingId: string | null = null;
    if (complaint.type === 'DISPUTE' && complaint.bookingId) {
      const bookingOutcome: DisputeBookingOutcome = input.outcome === 'REJECTED' ? 'RESTORE' : (input.bookingOutcome ?? defaultBookingOutcome(input.resolutionType));
      completion = await settleDisputedBooking(tx, complaint.bookingId, input.actorUserId, bookingOutcome, `Dispute ${complaint.ref} ${input.outcome === 'RESOLVED' ? 'resolved' : 'closed'}: ${resolution}`);
      if (bookingOutcome === 'REFUND_PENDING' && !input.refundId) refundBookingId = complaint.bookingId;
    }
    await audit(
      {
        actorUserId: input.actorUserId,
        action: 'admin.support.complaint.resolve',
        entityType: 'Complaint',
        entityId: complaint.id,
        before: { status: complaint.status },
        after: { status: input.outcome, resolutionType: input.resolutionType ?? null, refundId: input.refundId ?? null, bookingOutcome: input.bookingOutcome ?? null },
        req: input.req ?? null,
      },
      tx,
    );
    return { complaint, completion, refundBookingId };
  }, TX_OPTIONS);

  if (outcome.completion) await notifyCompletion(outcome.completion);
  if (outcome.refundBookingId) {
    // Full refund decided: open refund requests for everything refundable (finance approves them).
    const { refunds } = await requestBookingRefunds({
      bookingId: outcome.refundBookingId,
      reason: `Dispute ${outcome.complaint.ref} resolved with a full refund: ${resolution}`,
      requestedByUserId: input.actorUserId,
      complaintId: outcome.complaint.id,
    });
    const first = refunds[0];
    if (first) await prisma.complaint.updateMany({ where: { id: outcome.complaint.id, refundId: null }, data: { refundId: first.id } });
  }
  const recipients = [outcome.complaint.raisedByUserId, ...(outcome.complaint.type === 'DISPUTE' && outcome.complaint.againstUserId ? [outcome.complaint.againstUserId] : [])];
  await sendNoticeMany(recipients, {
    type: 'COMPLAINT_RESOLVED',
    title: input.outcome === 'RESOLVED' ? `Case ${outcome.complaint.ref} resolved` : `Case ${outcome.complaint.ref} closed`,
    body: resolution.length > 160 ? `${resolution.slice(0, 159)}…` : resolution,
    route: `/support/${outcome.complaint.id}`,
    data: { complaintId: outcome.complaint.id },
    category: 'ACCOUNT',
  });
  return loadComplaintDetail(outcome.complaint.id, outcome.complaint.raisedByUserId);
}

// ---------------------------------------------------------------------------------------------------
// Admin (staff) read models
// ---------------------------------------------------------------------------------------------------

/** GET /admin/support/complaints - every case, newest activity first. `assigned=me` uses `staffUserId`. */
export async function listAdminComplaints(staffUserId: string, query: AdminComplaintListQuery): Promise<Paginated<AdminComplaintSummaryDTO>> {
  const and: Prisma.ComplaintWhereInput[] = [];
  if (query.status?.length) and.push({ status: { in: query.status } });
  if (query.type) and.push({ type: query.type });
  if (query.assigned === 'me') and.push({ assignedAdminId: staffUserId });
  else if (query.assigned === 'none') and.push({ assignedAdminId: null });
  else if (query.assigned) and.push({ assignedAdminId: query.assigned });
  if (query.q) {
    and.push({
      OR: [
        { ref: { contains: query.q, mode: 'insensitive' } },
        { subject: { contains: query.q, mode: 'insensitive' } },
        { raisedBy: { name: { contains: query.q, mode: 'insensitive' } } },
        { raisedBy: { email: { contains: query.q.toLowerCase(), mode: 'insensitive' } } },
      ],
    });
  }
  const where: Prisma.ComplaintWhereInput = and.length ? { AND: and } : {};
  const houseUserId = await findHouseUserId();
  return paginate(
    query,
    (args) => prisma.complaint.findMany({ where, include: adminComplaintInclude, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], ...args }),
    () => prisma.complaint.count({ where }),
    (row) => toAdminComplaintSummary(row, houseUserId),
  );
}

/** GET /admin/support/complaints/:id - full case incl. internal notes. 404 when unknown. */
export async function getAdminComplaint(complaintId: string): Promise<AdminComplaintDetailDTO> {
  const row = await prisma.complaint.findUnique({ where: { id: complaintId }, include: adminComplaintInclude });
  if (!row) throw notFound('Support request not found.');
  const [messages, houseUserId] = await Promise.all([
    prisma.complaintMessage.findMany({ where: { complaintId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: adminComplaintMessageSelect }),
    findHouseUserId(),
  ]);
  const ids = [...new Set(messages.flatMap((m) => m.attachmentMediaIds))];
  const media = ids.length
    ? await prisma.mediaAsset.findMany({ where: { id: { in: ids } }, select: { id: true, storageKey: true, visibility: true, width: true, height: true } })
    : [];
  return toAdminComplaintDetail(row, messages, houseUserId, new Map<string, ComplaintMediaRow>(media.map((m) => [m.id, m])));
}
