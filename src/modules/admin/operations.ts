/**
 * Admin - service requests (projects), quotations, bookings (permission PROJECTS) and orders (permission
 * ORDERS), internal notes, admin cancellations with a refund decision. OWNER: WS2. Contract: docs/api/admin.md
 * §6, §7, §8 (list/detail/cancel), §11.
 *
 * SINGLE-VENDOR: staff prepare the one Poday Wala quotation per request, assign the request, schedule site
 * visits, decline requests, and fulfil orders of the house store. Job actions live in ./jobs.ts.
 *
 * Cancellation money rules (server truth; refunds always go through PAYMENTS' refunds service - finance then
 * approves / completes them in /admin/finance/refunds):
 *   Booking, nothing collected        → booking + project CANCELLED.
 *   Booking, money collected, FULL    → booking + project REFUND_PENDING and refund requests for everything
 *                                       refundable (requestBookingRefunds).
 *   Booking, PARTIAL { amount } / NONE → booking + project CANCELLED, Poday Wala keeps the rest (work already
 *                                       done), refund requests for `amount` spread over the booking's payments.
 *   Order unpaid                      → the whole checkout is cancelled and stock released.
 *   Order paid (before delivery)      → order REFUND_PENDING, stock released, full refund requested (COMMERCE's
 *                                       requestOrderRefund). Partial outcomes on delivered goods go through Support.
 * Disputed bookings are settled through Support (resolve the dispute), not cancelled here.
 */
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { authUser, hasAdminPermission } from '../../lib/auth/guards';
import { BookingStatus, OrderStatus, prisma, ProjectSource, ProjectStatus, QuotationStatus, type AdminPermission, type Prisma, type ProjectStatus as ProjectStatusT } from '../../lib/db';
import { getHouse } from '../../lib/house';
import { AppError, badRequest, conflict, forbidden, notFound } from '../../lib/errors';
import { idParamsSchema, paginate, parseBody, parseParams, parseQuery, zDateTime, zId, zQueryBoolean, zRupees } from '../../lib/http';
import { logger } from '../../lib/logger';
import { allocateProportionally, formatPKR } from '../../lib/money';
import { mediaUrl } from '../media/service';
import { notify } from '../notifications/service';
import { refundLabelFor } from './labels';
import { releaseOrderStock } from '../orders/stock';
import { requestOrderRefund } from '../orders/refunds';
import { toAdminPaymentDTO, toRefundDTO } from '../payments/dto';
import { getRefundableAmount, requestRefund } from '../payments/refunds';
import { getJobForProfile } from '../projects/bookings.service';
import { assertCanWorkOnBooking, assignmentInclude, toJobTeam } from '../projects/house-team';
import { assignProjectStaff, bookingHasPaymentInFlight, declineProject, scheduleSiteVisit, type AuditHook } from '../projects/projects.service';
import { endOfKarachiDay, reviseHouseQuotation, startOfKarachiDay, submitHouseQuotation, withdrawHouseQuotation } from '../projects/quotations.service';
import { quotationInputSchema } from '../projects/schemas';
import { FULFILMENT_TRANSITIONS, updateHouseOrderStatus } from '../orders/service';
import { supplierOrderStatusSchema } from '../orders/schemas';
import { requestBookingRefunds } from '../projects/refunds';
import { lineDisplayName } from '../suppliers/colors';
import { lockBookingRow, lockProjectRow, transitionBooking, transitionProject } from '../projects/status';
import { adminAudit, adminGuard, contains, dateRangeShape, isUuid, iso, listQuery, officeGuard, orderBy, reasonBody, toUserRef, userRefSelect } from './common';

const TX = { timeout: 20_000, maxWait: 10_000 } as const;
const CAPTURED_OPEN = ['SUCCESSFUL', 'PARTIALLY_REFUNDED'] as const;
const NON_TERMINAL_PROJECT: ProjectStatusT[] = (Object.values(ProjectStatus) as ProjectStatusT[]).filter((s) => !['COMPLETED', 'CANCELLED', 'REFUNDED'].includes(s));

// ---------------------------------------------------------------------------------------------------
// Internal notes
// ---------------------------------------------------------------------------------------------------

/** Entity types that accept internal notes, and the permission needed to read / write them. */
export const NOTE_ENTITY_PERMISSIONS = {
  Project: 'PROJECTS',
  Quotation: 'PROJECTS',
  Booking: 'PROJECTS',
  Order: 'ORDERS',
  OrderGroup: 'ORDERS',
  User: 'USERS',
  Payment: 'FINANCE',
  Refund: 'FINANCE',
  Complaint: 'SUPPORT',
  Product: 'CATALOG',
  TeamMember: 'PROJECTS',
} as const satisfies Record<string, AdminPermission>;
export type NoteEntityType = keyof typeof NOTE_ENTITY_PERMISSIONS;
const noteEntityTypes = Object.keys(NOTE_ENTITY_PERMISSIONS) as [NoteEntityType, ...NoteEntityType[]];

async function entityExists(type: NoteEntityType, id: string): Promise<boolean> {
  const where = { where: { id }, select: { id: true } } as const;
  switch (type) {
    case 'Project':
      return (await prisma.project.findUnique(where)) !== null;
    case 'Quotation':
      return (await prisma.quotation.findUnique(where)) !== null;
    case 'Booking':
      return (await prisma.booking.findUnique(where)) !== null;
    case 'Order':
      return (await prisma.order.findUnique(where)) !== null;
    case 'OrderGroup':
      return (await prisma.orderGroup.findUnique(where)) !== null;
    case 'User':
      return (await prisma.user.findUnique(where)) !== null;
    case 'Payment':
      return (await prisma.payment.findUnique(where)) !== null;
    case 'Refund':
      return (await prisma.refund.findUnique(where)) !== null;
    case 'Complaint':
      return (await prisma.complaint.findUnique(where)) !== null;
    case 'Product':
      return (await prisma.product.findUnique(where)) !== null;
    case 'TeamMember':
      return (await prisma.teamMember.findUnique(where)) !== null;
  }
}

/** Notes of one record, newest first, with author names. */
export async function listNotes(entityType: string, entityId: string) {
  const notes = await prisma.adminNote.findMany({ where: { entityType, entityId }, orderBy: { createdAt: 'desc' }, take: 100 });
  const authors = await prisma.user.findMany({ where: { id: { in: [...new Set(notes.map((n) => n.authorUserId))] } }, select: { id: true, name: true } });
  const nameOf = new Map(authors.map((a) => [a.id, a.name]));
  return notes.map((n) => ({ id: n.id, entityType: n.entityType, entityId: n.entityId, body: n.body, author: { id: n.authorUserId, name: nameOf.get(n.authorUserId) ?? null }, createdAt: n.createdAt.toISOString() }));
}

function assertNotePermission(req: FastifyRequest, type: NoteEntityType): void {
  if (!hasAdminPermission(authUser(req), NOTE_ENTITY_PERMISSIONS[type])) {
    throw forbidden("You don't have permission to do that.", { requiredPermission: NOTE_ENTITY_PERMISSIONS[type] });
  }
}

// ---------------------------------------------------------------------------------------------------
// Payments of a booking / order
// ---------------------------------------------------------------------------------------------------

async function bookingPayments(bookingId: string, milestoneIds: readonly string[]) {
  return prisma.payment.findMany({
    where: { OR: [{ purpose: 'BOOKING', referenceId: bookingId }, ...(milestoneIds.length ? [{ purpose: 'MILESTONE' as const, referenceId: { in: [...milestoneIds] } }] : [])] },
    include: { refunds: { orderBy: { createdAt: 'desc' } }, invoice: { select: { id: true } } },
    orderBy: { createdAt: 'asc' },
  });
}

function paymentSummary(rows: Awaited<ReturnType<typeof bookingPayments>>) {
  return rows.map((p) => ({ ...toAdminPaymentDTO(p, { invoiceId: p.invoice?.id ?? null }), refunds: p.refunds.map(toRefundDTO) }));
}

// ---------------------------------------------------------------------------------------------------
// Projects (service requests)
// ---------------------------------------------------------------------------------------------------

/** Inbox stages (docs/api/admin.md §6). */
export const PROJECT_STAGES = {
  NEW: ['SUBMITTED', 'AWAITING_QUOTATIONS'],
  QUOTED: ['QUOTATIONS_RECEIVED'],
  ACCEPTED: ['PROFESSIONAL_SELECTED', 'AWAITING_PAYMENT', 'PAID'],
  ACTIVE: ['SCHEDULED', 'IN_PROGRESS', 'AWAITING_CUSTOMER_APPROVAL', 'DISPUTED'],
  DONE: ['COMPLETED', 'CANCELLED', 'REFUND_PENDING', 'REFUNDED'],
} as const satisfies Record<string, readonly ProjectStatusT[]>;
type ProjectStage = keyof typeof PROJECT_STAGES;

function stageOfProject(status: ProjectStatusT): ProjectStage | null {
  for (const [stage, statuses] of Object.entries(PROJECT_STAGES) as Array<[ProjectStage, readonly ProjectStatusT[]]>) {
    if (statuses.includes(status)) return stage;
  }
  return null;
}

const projectListInclude = {
  customer: { select: userRefSelect },
  city: { select: { id: true, name: true } },
  area: { select: { id: true, name: true } },
  categories: { select: { category: { select: { id: true, name: true } } } },
  booking: { select: { id: true, ref: true, status: true, totalAmount: true, scheduledStart: true } },
  quotations: { where: { status: { not: 'WITHDRAWN' } }, orderBy: { updatedAt: 'desc' }, take: 1, select: { id: true, ref: true, status: true, revision: true, total: true, validUntil: true } },
  _count: { select: { complaints: true, photos: true } },
} satisfies Prisma.ProjectInclude;

function projectItem(row: Prisma.ProjectGetPayload<{ include: typeof projectListInclude }>, staffNames: Map<string, string | null>, now = new Date()) {
  const q = row.quotations[0] ?? null;
  const since = row.submittedAt ?? row.createdAt;
  return {
    id: row.id,
    ref: row.ref,
    title: row.title,
    status: row.status,
    stage: stageOfProject(row.status),
    source: row.source,
    propertyType: row.propertyType,
    city: row.city,
    area: row.area,
    categories: row.categories.map((c) => c.category),
    customer: toUserRef(row.customer),
    budgetMin: row.budgetMin,
    budgetMax: row.budgetMax,
    areaSqft: row.areaSqft,
    isCorporate: row.isCorporate,
    siteVisitRequested: row.siteVisitRequested,
    siteVisitAt: iso(row.siteVisitAt),
    assignedStaff: row.assignedStaffUserId ? { id: row.assignedStaffUserId, name: staffNames.get(row.assignedStaffUserId) ?? null } : null,
    quotation: q ? { id: q.id, ref: q.ref, status: q.status, revision: q.revision, total: q.total, validUntil: q.validUntil.toISOString() } : null,
    booking: row.booking ? { id: row.booking.id, ref: row.booking.ref, status: row.booking.status, totalAmount: row.booking.totalAmount, scheduledStart: iso(row.booking.scheduledStart) } : null,
    /** Hours since the request was submitted (inbox "age"). */
    ageHours: Math.max(0, Math.floor((now.getTime() - since.getTime()) / 3_600_000)),
    counts: { complaints: row._count.complaints, photos: row._count.photos },
    createdAt: row.createdAt.toISOString(),
    submittedAt: iso(row.submittedAt),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function staffNameMap(ids: Array<string | null | undefined>): Promise<Map<string, string | null>> {
  const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (unique.length === 0) return new Map();
  const users = await prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } });
  return new Map(users.map((u) => [u.id, u.name]));
}

async function projectDetail(id: string) {
  const row = await prisma.project.findUnique({
    where: { id },
    include: {
      ...projectListInclude,
      address: { select: { id: true, label: true, line1: true, line2: true, contactName: true, contactPhone: true, lat: true, lng: true } },
      services: { include: { service: { select: { id: true, name: true } } } },
      photos: { include: { media: { select: { storageKey: true, visibility: true, width: true, height: true } } }, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] },
      statusEvents: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 300 },
      quotations: {
        orderBy: { submittedAt: 'asc' },
        include: { revisions: { orderBy: { revision: 'desc' }, select: { revision: true, snapshot: true, createdAt: true } } },
      },
      aiDesign: { select: { id: true, sessionId: true, description: true, resultMedia: { select: { storageKey: true, visibility: true, width: true, height: true } } } },
      conversations: { select: { id: true, lastMessageAt: true } },
      complaints: { select: { id: true, ref: true, type: true, status: true, subject: true, createdAt: true } },
    },
  });
  if (!row || row.status === 'DRAFT') throw notFound('Request not found.');
  const actorIds = row.statusEvents.map((e) => e.actorUserId);
  const names = await staffNameMap([row.assignedStaffUserId, ...actorIds]);
  const latest = [...row.quotations].filter((q) => q.status !== 'WITHDRAWN').sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0] ?? null;
  return {
    ...projectItem({ ...row, quotations: latest ? [latest] : [] }, names),
    description: row.description,
    plotSize: row.plotSize,
    dimensions: row.dimensions,
    addressText: row.addressText,
    address: row.address
      ? { id: row.address.id, label: row.address.label, line1: row.address.line1, line2: row.address.line2, contactName: row.address.contactName, contactPhone: row.address.contactPhone }
      : null,
    lat: row.lat,
    lng: row.lng,
    preferredStartDate: iso(row.preferredStartDate),
    siteVisitNote: row.siteVisitNote,
    corporateInfo: row.corporateInfo,
    indicativeEstimate: row.indicativeEstimate ? { label: 'Indicative estimate - not a quotation', value: row.indicativeEstimate } : null,
    materialsList: row.materialsList ?? null,
    aiDesign: row.aiDesign
      ? { generationId: row.aiDesign.id, sessionId: row.aiDesign.sessionId, description: row.aiDesign.description, imageUrl: row.aiDesign.resultMedia ? mediaUrl(row.aiDesign.resultMedia) : null, label: 'AI visual concept - not a construction drawing' }
      : null,
    cancelledReason: row.cancelledReason,
    cancelledAt: iso(row.cancelledAt),
    completedAt: iso(row.completedAt),
    services: row.services.map((s) => s.service),
    photos: row.photos.map((p) => ({ id: p.id, kind: p.kind, caption: p.caption, url: mediaUrl(p.media), width: p.media.width, height: p.media.height })),
    conversationId: row.conversations.sort((a, b) => (b.lastMessageAt?.getTime() ?? 0) - (a.lastMessageAt?.getTime() ?? 0))[0]?.id ?? null,
    quotationHistory: row.quotations.map((q) => ({
      id: q.id,
      ref: q.ref,
      status: q.status,
      revision: q.revision,
      total: q.total,
      validUntil: q.validUntil.toISOString(),
      submittedAt: q.submittedAt.toISOString(),
      revisions: q.revisions.map((r) => {
        const snapshot = r.snapshot as { breakdown?: { total?: unknown } } | null;
        return { revision: r.revision, total: typeof snapshot?.breakdown?.total === 'number' ? snapshot.breakdown.total : null, createdAt: r.createdAt.toISOString() };
      }),
    })),
    timeline: row.statusEvents.map((e) => ({
      id: e.id,
      fromStatus: e.fromStatus,
      toStatus: e.toStatus,
      actor: e.actorUserId ? { id: e.actorUserId, name: names.get(e.actorUserId) ?? null, isCustomer: e.actorUserId === row.customerId } : null,
      note: e.note,
      createdAt: e.createdAt.toISOString(),
    })),
    complaints: row.complaints.map((c) => ({ ...c, createdAt: c.createdAt.toISOString() })),
    notes: await listNotes('Project', row.id),
    actions: {
      canQuote: (row.status === 'AWAITING_QUOTATIONS' || row.status === 'SUBMITTED') && (!latest || !['SUBMITTED', 'REVISED'].includes(latest.status)),
      canRevise: Boolean(latest) && ['AWAITING_QUOTATIONS', 'QUOTATIONS_RECEIVED'].includes(row.status) && latest?.status !== 'ACCEPTED',
      canDecline: ['SUBMITTED', 'AWAITING_QUOTATIONS', 'QUOTATIONS_RECEIVED'].includes(row.status),
      canScheduleSiteVisit: !['CANCELLED', 'COMPLETED', 'REFUNDED', 'REFUND_PENDING'].includes(row.status),
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// Bookings (jobs)
// ---------------------------------------------------------------------------------------------------

/** Job board stages (docs/api/admin.md §8). */
export const BOOKING_STAGES = {
  UNPAID: ['AWAITING_PAYMENT'],
  TO_SCHEDULE: ['CONFIRMED'],
  SCHEDULED: ['SCHEDULED'],
  IN_PROGRESS: ['IN_PROGRESS', 'DISPUTED'],
  AWAITING_APPROVAL: ['AWAITING_CUSTOMER_APPROVAL'],
  DONE: ['COMPLETED', 'CANCELLED', 'REFUND_PENDING', 'REFUNDED'],
} as const satisfies Record<string, readonly BookingStatus[]>;
type BookingStage = keyof typeof BOOKING_STAGES;

const bookingListInclude = {
  customer: { select: userRefSelect },
  project: { select: { id: true, ref: true, title: true, source: true, isCorporate: true, city: { select: { id: true, name: true } }, area: { select: { id: true, name: true } } } },
  milestones: { select: { id: true, status: true, amount: true } },
  assignments: { include: assignmentInclude },
} satisfies Prisma.BookingInclude;

const PAID_MILESTONE = ['PAID', 'IN_PROGRESS', 'SUBMITTED', 'APPROVED', 'DISPUTED'];

function bookingItem(row: Prisma.BookingGetPayload<{ include: typeof bookingListInclude }>) {
  const stage = (Object.entries(BOOKING_STAGES) as Array<[BookingStage, readonly BookingStatus[]]>).find(([, statuses]) => statuses.includes(row.status))?.[0] ?? null;
  return {
    id: row.id,
    ref: row.ref,
    status: row.status,
    stage,
    totalAmount: row.totalAmount,
    paidMilestonesAmount: row.milestones.filter((m) => PAID_MILESTONE.includes(m.status)).reduce((sum, m) => sum + m.amount, 0),
    paymentPlan: row.paymentPlan,
    project: row.project,
    customer: toUserRef(row.customer),
    team: toJobTeam(row.assignments),
    isRecurring: row.isRecurring,
    scheduledStart: iso(row.scheduledStart),
    scheduledEnd: iso(row.scheduledEnd),
    startedAt: iso(row.startedAt),
    completedAt: iso(row.completedAt),
    cancelledAt: iso(row.cancelledAt),
    cancellationReason: row.cancellationReason,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * GET /admin/bookings/:id - the staff job view (JobDTO from projects/dto: milestones, progress with photos,
 * customer contact and address, team, actions) + payments with refunds, complaints and internal notes.
 */
export async function bookingDetail(id: string, viewer?: { canManage: boolean }) {
  const house = await getHouse();
  const row = await prisma.booking.findUnique({
    where: { id },
    include: {
      ...bookingListInclude,
      milestones: { orderBy: { sequence: 'asc' } },
      quotation: { select: { id: true, ref: true, total: true, revision: true } },
      complaints: { select: { id: true, ref: true, type: true, status: true, subject: true, createdAt: true } },
    },
  });
  if (!row || row.professionalId !== house.teamProfileId) throw notFound('Job not found.');
  const [job, payments, conversation] = await Promise.all([
    getJobForProfile(house.teamProfileId, id),
    bookingPayments(row.id, row.milestones.map((m) => m.id)),
    prisma.conversation.findFirst({ where: { projectId: row.projectId, customerId: row.customerId, professionalId: house.teamProfileId }, select: { id: true } }),
  ]);
  const collected = payments.filter((p) => (CAPTURED_OPEN as readonly string[]).includes(p.status)).reduce((sum, p) => sum + p.amount - p.refundedAmount, 0);
  const canManage = viewer?.canManage ?? true;
  return {
    ...job,
    stage: bookingItem({ ...row, milestones: row.milestones }).stage,
    customerRef: canManage ? toUserRef(row.customer) : null,
    quotation: row.quotation,
    confirmedAt: iso(row.confirmedAt),
    collectedAmount: collected,
    paymentRecords: canManage ? paymentSummary(payments) : [],
    complaints: row.complaints.map((c) => ({ ...c, createdAt: c.createdAt.toISOString() })),
    conversationId: conversation?.id ?? job.conversationId ?? null,
    notes: canManage ? await listNotes('Booking', row.id) : [],
    actions: {
      ...job.actions,
      canSchedule: canManage && job.actions.canSchedule,
      canStopRecurring: canManage && job.actions.canStopRecurring,
      canAssignTeam: canManage && !['CANCELLED', 'REFUND_PENDING', 'REFUNDED', 'COMPLETED'].includes(row.status),
      canCancel: canManage && !['CANCELLED', 'REFUND_PENDING', 'REFUNDED', 'COMPLETED', 'DISPUTED'].includes(row.status),
    },
  };
}

const cancelBookingBody = reasonBody.extend({
  refund: z
    .object({ mode: z.enum(['FULL', 'PARTIAL', 'NONE']), amount: zRupees.min(1).optional() })
    .refine((r) => r.mode !== 'PARTIAL' || r.amount !== undefined, { message: 'Enter the amount to refund.', path: ['amount'] })
    .default({ mode: 'FULL' }),
});

async function cancelBookingAsAdmin(req: FastifyRequest, bookingId: string, body: z.output<typeof cancelBookingBody>) {
  const me = authUser(req);
  const head = await prisma.booking.findUnique({ where: { id: bookingId }, select: { projectId: true } });
  if (!head) throw notFound('Booking not found.');
  const outcome = await prisma.$transaction(async (tx) => {
    await lockProjectRow(tx, head.projectId);
    await lockBookingRow(tx, bookingId);
    const booking = await tx.booking.findUniqueOrThrow({
      where: { id: bookingId },
      include: { milestones: { select: { id: true } }, project: { select: { title: true, status: true } } },
    });
    if (booking.status === 'DISPUTED') throw new AppError('BOOKING_DISPUTED', 'This booking is in dispute. Resolve the dispute in Support instead.', { statusCode: 409 });
    if (['CANCELLED', 'REFUND_PENDING', 'REFUNDED', 'COMPLETED'].includes(booking.status)) {
      throw new AppError('BOOKING_NOT_CANCELLABLE', `This booking is ${booking.status.toLowerCase().replace(/_/g, ' ')} and cannot be cancelled.`, { statusCode: 409 });
    }
    const milestoneIds = booking.milestones.map((m) => m.id);
    if (await bookingHasPaymentInFlight(tx, bookingId, milestoneIds)) {
      throw new AppError('PAYMENT_IN_PROGRESS', 'A payment for this booking is being processed. Wait for it to finish, then try again.', { statusCode: 409 });
    }
    const paid = await tx.payment.findMany({
      where: { status: { in: [...CAPTURED_OPEN] }, OR: [{ purpose: 'BOOKING', referenceId: bookingId }, ...(milestoneIds.length ? [{ purpose: 'MILESTONE' as const, referenceId: { in: milestoneIds } }] : [])] },
      select: { id: true, amount: true, refundedAmount: true },
      orderBy: { createdAt: 'asc' },
    });
    const collected = paid.reduce((sum, p) => sum + p.amount - p.refundedAmount, 0);
    const now = new Date();
    let mode = body.refund.mode;
    let refundAmount = 0;
    if (collected === 0) {
      mode = 'NONE';
    } else if (mode === 'FULL') {
      refundAmount = collected;
    } else if (mode === 'PARTIAL') {
      refundAmount = body.refund.amount ?? 0;
      if (refundAmount > collected) throw badRequest(`The refund can be at most ${formatPKR(collected)} (what was collected).`, { fields: { 'refund.amount': `At most ${collected}.` } });
      if (refundAmount === collected) mode = 'FULL';
    }
    const note = `Cancelled by Poday Wala: ${body.reason}`;
    if (mode === 'FULL') {
      await transitionBooking(tx, { bookingId, from: [booking.status], to: 'REFUND_PENDING', data: { cancelledAt: now, cancellationReason: body.reason, nextCycleAt: null, payoutHold: true } });
      await transitionProject(tx, { projectId: booking.projectId, from: NON_TERMINAL_PROJECT, to: 'REFUND_PENDING', actorUserId: me.id, note: `${note}. A full refund of ${formatPKR(collected)} was requested.`, data: { cancelledReason: body.reason, cancelledAt: now } });
    } else {
      await transitionBooking(tx, { bookingId, from: [booking.status], to: 'CANCELLED', data: { cancelledAt: now, cancellationReason: body.reason, nextCycleAt: null, payoutHold: false } });
      await transitionProject(tx, {
        projectId: booking.projectId,
        from: NON_TERMINAL_PROJECT,
        to: 'CANCELLED',
        actorUserId: me.id,
        note: refundAmount > 0 ? `${note}. A partial refund of ${formatPKR(refundAmount)} was requested.` : note,
        data: { cancelledReason: body.reason, cancelledAt: now },
      });
      if (collected > 0) {
        // Poday Wala keeps what is not refunded (work already done): the revenue records become final.
        await tx.commissionRecord.updateMany({ where: { bookingId, status: 'PENDING' }, data: { status: 'EARNED', earnedAt: now } });
      }
    }
    await adminAudit(
      req,
      { action: 'admin.booking.cancel', entityType: 'Booking', entityId: bookingId, before: { status: booking.status, projectStatus: booking.project.status }, after: { reason: body.reason, refundMode: mode, collected, refundAmount } },
      tx,
    );
    return { booking, mode, collected, refundAmount, payments: paid };
  }, TX);

  let requested = 0;
  const refundIds: string[] = [];
  if (outcome.mode === 'FULL') {
    const result = await requestBookingRefunds({ bookingId, reason: `Booking ${outcome.booking.ref} cancelled by Poday Wala: ${body.reason}`, requestedByUserId: me.id });
    requested = result.requestedAmount;
    refundIds.push(...result.refunds.map((r) => r.id));
  } else if (outcome.refundAmount > 0) {
    const caps = await Promise.all(outcome.payments.map((p) => getRefundableAmount(p.id)));
    const capTotal = caps.reduce((a, b) => a + b, 0);
    const shares = capTotal <= 0 ? caps.map(() => 0) : allocateProportionally(Math.min(outcome.refundAmount, capTotal), caps);
    for (const [index, payment] of outcome.payments.entries()) {
      const amount = Math.min(shares[index] ?? 0, caps[index] ?? 0);
      if (amount <= 0) continue;
      try {
        const refund = await requestRefund({ paymentId: payment.id, amount, reason: `Booking ${outcome.booking.ref} cancelled by Poday Wala (partial refund): ${body.reason}`.slice(0, 1000), requestedByUserId: me.id });
        requested += amount;
        refundIds.push(refund.id);
      } catch (error) {
        logger.error({ err: error, bookingId, paymentId: payment.id }, 'Partial refund request failed');
      }
    }
  }
  const refundText = requested > 0 ? ` A refund of ${formatPKR(requested)} is being processed to your original payment method.` : '';
  await notify({ userId: outcome.booking.customerId, type: 'BOOKING_CANCELLED_BY_ADMIN', title: 'Booking cancelled', body: `Poday Wala cancelled your booking for "${outcome.booking.project.title}". Reason: ${body.reason}.${refundText}`, category: 'PROJECTS', data: { route: `/booking/${bookingId}`, bookingId } });
  return { refund: { mode: outcome.mode, collected: outcome.collected, requested, refundIds, label: refundLabelFor(outcome.mode) }, booking: await bookingDetail(bookingId) };
}

// ---------------------------------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------------------------------

const orderListInclude = {
  customer: { select: userRefSelect },
  group: { select: { id: true, ref: true, status: true, paymentId: true, cityId: true } },
  _count: { select: { items: true } },
} satisfies Prisma.OrderInclude;

function orderItem(row: Prisma.OrderGetPayload<{ include: typeof orderListInclude }>) {
  return {
    id: row.id,
    ref: row.ref,
    status: row.status,
    subtotal: row.subtotal,
    deliveryFee: row.deliveryFee,
    discount: row.discount,
    total: row.total,
    stage: orderStageOf(row.status),
    customer: toUserRef(row.customer),
    group: { id: row.group.id, ref: row.group.ref, status: row.group.status },
    itemCount: row._count.items,
    paidAt: iso(row.paidAt),
    deliveredAt: iso(row.deliveredAt),
    cancelledAt: iso(row.cancelledAt),
    cancelledReason: row.cancelledReason,
    refundId: row.refundId,
    createdAt: row.createdAt.toISOString(),
  };
}

async function orderDetail(id: string) {
  const row = await prisma.order.findUnique({
    where: { id },
    include: {
      ...orderListInclude,
      group: { select: { id: true, ref: true, status: true, paymentId: true, cityId: true, addressSnapshot: true, total: true, discountTotal: true } },
      items: true,
      statusEvents: { orderBy: { createdAt: 'asc' } },
      complaints: { select: { id: true, ref: true, type: true, status: true, subject: true, createdAt: true } },
    },
  });
  if (!row) throw notFound('Order not found.');
  const payments = await prisma.payment.findMany({ where: { purpose: 'ORDER', referenceId: row.groupId }, include: { refunds: { orderBy: { createdAt: 'desc' } }, invoice: { select: { id: true } } }, orderBy: { createdAt: 'asc' } });
  return {
    ...orderItem(row),
    group: { id: row.group.id, ref: row.group.ref, status: row.group.status, total: row.group.total, discountTotal: row.group.discountTotal },
    deliveryAddress: row.group.addressSnapshot,
    estimatedDeliveryDate: iso(row.estimatedDeliveryDate),
    supplierNote: row.supplierNote,
    items: row.items.map((i) => ({ id: i.id, productId: i.productId, productName: i.productName, variantId: i.variantId, variantLabel: i.variantLabel, color: i.color, displayName: lineDisplayName(i.productName, i.variantLabel, i.color), unitLabel: i.unitLabel, unitPrice: i.unitPrice, quantity: i.quantity, lineTotal: i.lineTotal, deliveryCharge: i.deliveryCharge })),
    timeline: row.statusEvents.map((e) => ({ id: e.id, fromStatus: e.fromStatus, toStatus: e.toStatus, actorUserId: e.actorUserId, note: e.note, createdAt: e.createdAt.toISOString() })),
    payments: paymentSummary(payments),
    complaints: row.complaints.map((c) => ({ ...c, createdAt: c.createdAt.toISOString() })),
    notes: await listNotes('Order', row.id),
    actions: {
      canCancel: ['AWAITING_PAYMENT', 'PAID', 'CONFIRMED', 'PROCESSING', 'OUT_FOR_DELIVERY'].includes(row.status),
      nextStatuses: [...(FULFILMENT_TRANSITIONS[row.status] ?? [])].filter((s) => s !== 'CANCELLED'),
    },
  };
}

const CANCELLABLE_PAID_ORDER = ['PAID', 'CONFIRMED', 'PROCESSING', 'OUT_FOR_DELIVERY'] as const;

/** Order board stages (docs/api/admin.md §11). */
export const ORDER_STAGES = {
  TO_CONFIRM: ['PAID'],
  TO_DISPATCH: ['CONFIRMED', 'PROCESSING'],
  OUT: ['OUT_FOR_DELIVERY'],
  DELIVERED: ['DELIVERED', 'COMPLETED'],
  ISSUES: ['CANCELLED', 'REFUND_PENDING', 'REFUNDED'],
} as const satisfies Record<string, readonly OrderStatus[]>;
type OrderStage = keyof typeof ORDER_STAGES;

function orderStageOf(status: OrderStatus): OrderStage | null {
  return (Object.entries(ORDER_STAGES) as Array<[OrderStage, readonly OrderStatus[]]>).find(([, statuses]) => statuses.includes(status))?.[0] ?? null;
}

async function cancelOrderAsAdmin(req: FastifyRequest, orderId: string, reason: string) {
  const me = authUser(req);
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: { select: { productId: true } }, group: { select: { id: true, ref: true, status: true, paymentId: true } } },
  });
  if (!order) throw notFound('Order not found.');
  if (order.status === 'AWAITING_PAYMENT') {
    const inFlight = await prisma.payment.count({ where: { purpose: 'ORDER', referenceId: order.groupId, status: { in: ['PENDING', 'PROCESSING'] }, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] } });
    if (inFlight > 0) throw new AppError('PAYMENT_IN_PROGRESS', 'A payment for this checkout is being processed. Wait for it to finish, then try again.', { statusCode: 409 });
    const cancelledIds = await prisma.$transaction(async (tx) => {
      const moved = await tx.orderGroup.updateMany({ where: { id: order.groupId, status: 'AWAITING_PAYMENT' }, data: { status: 'CANCELLED' } });
      if (moved.count === 0) throw conflict('This checkout changed in the meantime. Please refresh.');
      const orders = await tx.order.findMany({ where: { groupId: order.groupId, status: 'AWAITING_PAYMENT' }, select: { id: true } });
      const now = new Date();
      await tx.order.updateMany({ where: { id: { in: orders.map((o) => o.id) } }, data: { status: 'CANCELLED', cancelledAt: now, cancelledReason: reason } });
      await tx.orderStatusEvent.createMany({ data: orders.map((o) => ({ orderId: o.id, fromStatus: 'AWAITING_PAYMENT' as const, toStatus: 'CANCELLED' as const, actorUserId: me.id, note: `Cancelled by Poday Wala before payment: ${reason}` })) });
      for (const o of orders) await releaseOrderStock(tx, o.id, me.id, 'Unpaid order cancelled by Poday Wala');
      await adminAudit(req, { action: 'admin.order.cancel', entityType: 'OrderGroup', entityId: order.groupId, before: { status: 'AWAITING_PAYMENT' }, after: { status: 'CANCELLED', reason, orderIds: orders.map((o) => o.id) } }, tx);
      return orders.map((o) => o.id);
    });
    await notify({ userId: order.customerId, type: 'ORDER_CANCELLED_BY_ADMIN', title: 'Order cancelled', body: `Poday Wala cancelled your unpaid order ${order.ref}. Reason: ${reason}. Nothing was charged.`, category: 'ORDERS', data: { route: `/order/${order.id}`, orderId: order.id } });
    return { refund: { mode: 'NONE' as const, requested: 0, refundId: null, label: refundLabelFor('NONE') }, cancelledOrderIds: cancelledIds, order: await orderDetail(orderId) };
  }
  if (!(CANCELLABLE_PAID_ORDER as readonly string[]).includes(order.status)) {
    throw new AppError('ORDER_NOT_CANCELLABLE', `This order is ${order.status.toLowerCase().replace(/_/g, ' ')}. Delivered orders are handled through Support (dispute) or a finance refund.`, { statusCode: 409 });
  }
  if (!order.group.paymentId) throw conflict('This paid order has no payment on record. Ask finance to check it before cancelling.', { reason: 'PAYMENT_MISSING' });
  await prisma.$transaction(async (tx) => {
    const now = new Date();
    const moved = await tx.order.updateMany({ where: { id: order.id, status: order.status }, data: { status: 'REFUND_PENDING', cancelledAt: now, cancelledReason: reason, refundRequestedAt: now } });
    if (moved.count === 0) throw conflict('This order changed in the meantime. Please refresh and try again.');
    await tx.orderStatusEvent.createMany({
      data: [
        { orderId: order.id, fromStatus: order.status, toStatus: 'CANCELLED', actorUserId: me.id, note: `Cancelled by Poday Wala: ${reason}` },
        { orderId: order.id, fromStatus: 'CANCELLED', toStatus: 'REFUND_PENDING', actorUserId: me.id, note: `Full refund of ${formatPKR(order.total)} requested` },
      ],
    });
    await releaseOrderStock(tx, order.id, me.id, 'Order cancelled by Poday Wala');
    for (const productId of new Set(order.items.map((item) => item.productId))) {
      await tx.product.updateMany({ where: { id: productId, soldCount: { gt: 0 } }, data: { soldCount: { decrement: 1 } } });
    }
    await adminAudit(req, { action: 'admin.order.cancel', entityType: 'Order', entityId: order.id, before: { status: order.status }, after: { status: 'REFUND_PENDING', reason, refundAmount: order.total } }, tx);
  }, TX);
  const result = await requestOrderRefund({ paymentId: order.group.paymentId, amount: order.total, reason: `Cancelled by Poday Wala: ${reason}`, requestedByUserId: me.id, orderIds: [order.id], ref: order.ref });
  await notify({ userId: order.customerId, type: 'ORDER_CANCELLED_BY_ADMIN', title: 'Order cancelled', body: `Poday Wala cancelled order ${order.ref}. Reason: ${reason}. A refund of ${formatPKR(order.total)} is being processed to your original payment method.`, category: 'ORDERS', data: { route: `/order/${order.id}`, orderId: order.id } });
  return {
    refund: { mode: 'FULL' as const, requested: result.status === 'REQUESTED' ? order.total : 0, refundId: result.status === 'REQUESTED' ? result.refundId : null, label: refundLabelFor(result.status === 'REQUESTED' ? 'FULL' : 'MANUAL_REVIEW') },
    cancelledOrderIds: [order.id],
    order: await orderDetail(orderId),
  };
}

// ---------------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------------

export const adminOperationsRoutes: FastifyPluginAsync = async (app) => {
  const PROJECTS = adminGuard('PROJECTS');
  const ORDERS = adminGuard('ORDERS');
  const OFFICE = officeGuard();
  const JOB_VIEW = adminGuard('PROJECTS', 'FIELD_TEAM');
  const auditHook = (req: FastifyRequest): AuditHook => (tx, entry) => adminAudit(req, entry, tx);

  // ---- notes (any office staff; per-entity permission)
  app.get('/notes', { preHandler: OFFICE }, async (req) => {
    const query = parseQuery(z.object({ entityType: z.enum(noteEntityTypes), entityId: zId }), req);
    assertNotePermission(req, query.entityType);
    return { items: await listNotes(query.entityType, query.entityId) };
  });

  app.post('/notes', { preHandler: OFFICE }, async (req, reply) => {
    const body = parseBody(z.object({ entityType: z.enum(noteEntityTypes), entityId: zId, body: z.string().trim().min(2).max(4000) }), req);
    assertNotePermission(req, body.entityType);
    if (!(await entityExists(body.entityType, body.entityId))) throw notFound('Record not found.');
    const note = await prisma.$transaction(async (tx) => {
      const created = await tx.adminNote.create({ data: { entityType: body.entityType, entityId: body.entityId, authorUserId: authUser(req).id, body: body.body } });
      await adminAudit(req, { action: 'admin.note.add', entityType: body.entityType, entityId: body.entityId, after: { noteId: created.id, body: body.body } }, tx);
      return created;
    });
    const author = await prisma.user.findUnique({ where: { id: note.authorUserId }, select: { name: true } });
    return reply.code(201).send({ id: note.id, entityType: note.entityType, entityId: note.entityId, body: note.body, author: { id: note.authorUserId, name: author?.name ?? null }, createdAt: note.createdAt.toISOString() });
  });

  // ---- service requests
  const projectQuery = listQuery(['submittedAt', 'createdAt', 'updatedAt', 'budgetMax', 'siteVisitAt'] as const)
    .extend({
      stage: z.enum(Object.keys(PROJECT_STAGES) as [ProjectStage, ...ProjectStage[]]).optional(),
      status: z.enum(ProjectStatus).optional(),
      source: z.enum(ProjectSource).optional(),
      cityId: zId.optional(),
      customerId: zId.optional(),
      assignedTo: z.union([z.literal('me'), z.literal('none'), zId]).optional(),
      siteVisit: z.enum(['today', 'upcoming']).optional(),
      isCorporate: zQueryBoolean.optional(),
    })
    .extend(dateRangeShape);

  app.get('/projects', { preHandler: PROJECTS }, async (req) => {
    const query = parseQuery(projectQuery, req);
    const now = new Date();
    const statusFilter: Prisma.ProjectWhereInput = query.status
      ? { status: query.status }
      : query.stage
        ? { status: { in: [...PROJECT_STAGES[query.stage]] } }
        : { status: { not: 'DRAFT' } };
    const where: Prisma.ProjectWhereInput = {
      AND: [
        statusFilter,
        ...(query.source ? [{ source: query.source }] : []),
        ...(query.cityId ? [{ cityId: query.cityId }] : []),
        ...(query.customerId ? [{ customerId: query.customerId }] : []),
        ...(query.isCorporate !== undefined ? [{ isCorporate: query.isCorporate }] : []),
        ...(query.assignedTo ? [{ assignedStaffUserId: query.assignedTo === 'me' ? authUser(req).id : query.assignedTo === 'none' ? null : query.assignedTo }] : []),
        ...(query.siteVisit === 'today' ? [{ siteVisitAt: { gte: startOfKarachiDay(now), lte: endOfKarachiDay(now) } }] : []),
        ...(query.siteVisit === 'upcoming' ? [{ siteVisitAt: { gte: now } }] : []),
        ...(query.from || query.to ? [{ createdAt: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lt: query.to } : {}) } }] : []),
        ...(query.q ? [{ OR: [...(isUuid(query.q) ? [{ id: query.q }] : []), { ref: contains(query.q) }, { title: contains(query.q) }, { customer: { name: contains(query.q) } }] }] : []),
      ],
    };
    const nullable = ['submittedAt', 'budgetMax', 'siteVisitAt'].includes(query.sort);
    const sort = nullable ? [{ [query.sort]: { sort: query.order, nulls: 'last' } }, { id: query.order }] : orderBy(query.sort, query.order);
    const rows = await prisma.project.findMany({ where, include: projectListInclude, orderBy: sort as Prisma.ProjectOrderByWithRelationInput[], skip: (query.page - 1) * query.pageSize, take: query.pageSize });
    const [total, names] = await Promise.all([prisma.project.count({ where }), staffNameMap(rows.map((r) => r.assignedStaffUserId))]);
    return { items: rows.map((r) => projectItem(r, names, now)), page: query.page, pageSize: query.pageSize, total, hasMore: query.page * query.pageSize < total };
  });

  app.get('/projects/:id', { preHandler: PROJECTS }, async (req) => projectDetail(parseParams(idParamsSchema, req).id));

  app.post('/projects/:id/assign', { preHandler: PROJECTS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { staffUserId } = parseBody(z.object({ staffUserId: zId.nullable() }), req);
    await assignProjectStaff(authUser(req).id, id, staffUserId, auditHook(req));
    return projectDetail(id);
  });

  app.post('/projects/:id/site-visit', { preHandler: PROJECTS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(z.object({ at: zDateTime, note: z.string().trim().max(1000).optional().transform((v) => (v ? v : undefined)) }), req);
    await scheduleSiteVisit(authUser(req).id, id, body, auditHook(req));
    return projectDetail(id);
  });

  app.post('/projects/:id/decline', { preHandler: PROJECTS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { reason } = parseBody(reasonBody, req);
    await declineProject(authUser(req).id, id, reason, auditHook(req));
    return projectDetail(id);
  });

  // ---- quotations
  app.post('/projects/:id/quotation', { preHandler: PROJECTS }, async (req, reply) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(quotationInputSchema, req);
    const quotation = await submitHouseQuotation(authUser(req).id, id, body);
    await adminAudit(req, { action: 'admin.quotation.submit', entityType: 'Quotation', entityId: quotation.id, after: { projectId: id, total: quotation.total, revision: quotation.revision } });
    return reply.code(201).send(quotation);
  });

  app.put('/quotations/:id', { preHandler: PROJECTS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(quotationInputSchema, req);
    const before = await prisma.quotation.findUnique({ where: { id }, select: { total: true, revision: true, status: true } });
    const quotation = await reviseHouseQuotation(authUser(req).id, id, body);
    await adminAudit(req, { action: 'admin.quotation.revise', entityType: 'Quotation', entityId: id, before, after: { total: quotation.total, revision: quotation.revision, status: quotation.status } });
    return quotation;
  });

  app.post('/quotations/:id/withdraw', { preHandler: PROJECTS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { reason } = parseBody(z.object({ reason: z.string().trim().max(1000).optional().transform((v) => (v ? v : undefined)) }), req);
    const before = await prisma.quotation.findUnique({ where: { id }, select: { status: true } });
    const quotation = await withdrawHouseQuotation(authUser(req).id, id, reason);
    await adminAudit(req, { action: 'admin.quotation.withdraw', entityType: 'Quotation', entityId: id, before, after: { status: quotation.status, reason: reason ?? null } });
    return quotation;
  });

  const quotationQuery = listQuery(['submittedAt', 'total', 'validUntil'] as const).extend({ status: z.enum(QuotationStatus).optional(), projectId: zId.optional() });
  const quotationInclude = { project: { select: { id: true, ref: true, title: true, customerId: true, status: true } } } satisfies Prisma.QuotationInclude;
  const quotationItem = (q: Prisma.QuotationGetPayload<{ include: typeof quotationInclude }>) => ({
    id: q.id,
    ref: q.ref,
    status: q.status,
    revision: q.revision,
    total: q.total,
    paymentPlan: q.paymentPlan,
    isRecurring: q.isRecurring,
    project: q.project,
    validUntil: q.validUntil.toISOString(),
    submittedAt: q.submittedAt.toISOString(),
    acceptedAt: iso(q.acceptedAt),
    label: 'Poday Wala quotation',
  });

  app.get('/quotations', { preHandler: PROJECTS }, async (req) => {
    const query = parseQuery(quotationQuery, req);
    const where: Prisma.QuotationWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.projectId ? { projectId: query.projectId } : {}),
      ...(query.q ? { OR: [...(isUuid(query.q) ? [{ id: query.q }] : []), { ref: contains(query.q) }, { project: { title: contains(query.q) } }] } : {}),
    };
    return paginate(query, (args) => prisma.quotation.findMany({ where, include: quotationInclude, orderBy: orderBy(query.sort, query.order), ...args }), () => prisma.quotation.count({ where }), quotationItem);
  });

  app.get('/quotations/:id', { preHandler: PROJECTS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const q = await prisma.quotation.findUnique({ where: { id }, include: { ...quotationInclude, lineItems: { orderBy: { sortOrder: 'asc' } }, milestones: { orderBy: { sequence: 'asc' } }, revisions: { orderBy: { revision: 'desc' }, select: { revision: true, snapshot: true, createdAt: true } } } });
    if (!q) throw notFound('Quotation not found.');
    return {
      ...quotationItem(q),
      serviceDescription: q.serviceDescription,
      costs: { materialCost: q.materialCost, labourCost: q.labourCost, transportCost: q.transportCost, otherCharges: q.otherCharges, otherChargesNote: q.otherChargesNote, discount: q.discount, total: q.total },
      estimatedDays: q.estimatedDays,
      proposedStartDate: iso(q.proposedStartDate),
      terms: q.terms,
      notes: q.notes,
      rejectionReason: q.rejectionReason,
      recurring: q.isRecurring ? { interval: q.recurrenceInterval, visitsPerCycle: q.visitsPerCycle } : null,
      lineItems: q.lineItems.map((l) => ({ id: l.id, type: l.type, description: l.description, quantity: l.quantity, unitLabel: l.unitLabel, unitPrice: l.unitPrice, total: l.total })),
      milestones: q.milestones.map((m) => ({ id: m.id, sequence: m.sequence, title: m.title, description: m.description, amount: m.amount, dueAfterDays: m.dueAfterDays })),
      revisions: q.revisions.map((r) => ({ revision: r.revision, snapshot: r.snapshot, createdAt: r.createdAt.toISOString() })),
      adminNotes: await listNotes('Quotation', q.id),
    };
  });

  // ---- bookings (jobs)
  const bookingQuery = listQuery(['createdAt', 'totalAmount', 'scheduledStart'] as const).extend({
    status: z.enum(BookingStatus).optional(),
    stage: z.enum(Object.keys(BOOKING_STAGES) as [BookingStage, ...BookingStage[]]).optional(),
    customerId: zId.optional(),
    teamMemberId: zId.optional(),
    isRecurring: zQueryBoolean.optional(),
    ...dateRangeShape,
  });

  app.get('/bookings', { preHandler: PROJECTS }, async (req) => {
    const query = parseQuery(bookingQuery, req);
    const house = await getHouse();
    const where: Prisma.BookingWhereInput = {
      professionalId: house.teamProfileId,
      ...(query.status ? { status: query.status } : query.stage ? { status: { in: [...BOOKING_STAGES[query.stage]] } } : {}),
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(query.teamMemberId ? { assignments: { some: { teamMemberId: query.teamMemberId } } } : {}),
      ...(query.isRecurring !== undefined ? { isRecurring: query.isRecurring } : {}),
      ...(query.from || query.to ? { scheduledStart: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lt: query.to } : {}) } } : {}),
      ...(query.q ? { OR: [...(isUuid(query.q) ? [{ id: query.q }] : []), { ref: contains(query.q) }, { project: { title: contains(query.q) } }, { customer: { name: contains(query.q) } }] } : {}),
    };
    const sort = query.sort === 'scheduledStart' ? [{ scheduledStart: { sort: query.order, nulls: 'last' } }, { id: query.order }] : orderBy(query.sort, query.order);
    return paginate(query, (args) => prisma.booking.findMany({ where, include: bookingListInclude, orderBy: sort as Prisma.BookingOrderByWithRelationInput[], ...args }), () => prisma.booking.count({ where }), bookingItem);
  });

  app.get('/bookings/:id', { preHandler: JOB_VIEW }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const me = authUser(req);
    await assertCanWorkOnBooking(me, id);
    return bookingDetail(id, { canManage: hasAdminPermission(me, 'PROJECTS') });
  });

  app.post('/bookings/:id/cancel', { preHandler: PROJECTS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return cancelBookingAsAdmin(req, id, parseBody(cancelBookingBody, req));
  });

  // ---- orders
  const orderQuery = listQuery(['createdAt', 'total', 'paidAt'] as const).extend({
    status: z.enum(OrderStatus).optional(),
    stage: z.enum(Object.keys(ORDER_STAGES) as [OrderStage, ...OrderStage[]]).optional(),
    customerId: zId.optional(),
    groupId: zId.optional(),
    ...dateRangeShape,
  });

  app.get('/orders', { preHandler: ORDERS }, async (req) => {
    const query = parseQuery(orderQuery, req);
    const where: Prisma.OrderWhereInput = {
      ...(query.status ? { status: query.status } : query.stage ? { status: { in: [...ORDER_STAGES[query.stage]] } } : {}),
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(query.groupId ? { groupId: query.groupId } : {}),
      ...(query.from || query.to ? { createdAt: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lt: query.to } : {}) } } : {}),
      ...(query.q ? { OR: [...(isUuid(query.q) ? [{ id: query.q }] : []), { ref: contains(query.q) }, { group: { ref: contains(query.q) } }, { customer: { name: contains(query.q) } }] } : {}),
    };
    const sort = query.sort === 'paidAt' ? [{ paidAt: { sort: query.order, nulls: 'last' } }, { id: query.order }] : orderBy(query.sort, query.order);
    const [page, grouped] = await Promise.all([
      paginate(query, (args) => prisma.order.findMany({ where, include: orderListInclude, orderBy: sort as Prisma.OrderOrderByWithRelationInput[], ...args }), () => prisma.order.count({ where }), orderItem),
      prisma.order.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);
    const counts = Object.fromEntries(
      (Object.entries(ORDER_STAGES) as Array<[OrderStage, readonly OrderStatus[]]>).map(([stage, statuses]) => [stage, grouped.filter((g) => statuses.includes(g.status)).reduce((sum, g) => sum + g._count._all, 0)]),
    ) as Record<OrderStage, number>;
    return { ...page, counts };
  });

  app.get('/orders/:id', { preHandler: ORDERS }, async (req) => orderDetail(parseParams(idParamsSchema, req).id));

  app.post('/orders/:id/status', { preHandler: ORDERS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(supplierOrderStatusSchema, req);
    if (body.status === 'CANCELLED') throw badRequest('Use "Cancel order" to cancel (it handles the refund).', { fields: { status: 'Use POST /orders/:id/cancel.' } });
    const before = await prisma.order.findUnique({ where: { id }, select: { status: true } });
    if (!before) throw notFound('Order not found.');
    await updateHouseOrderStatus(authUser(req).id, id, body);
    await adminAudit(req, { action: 'admin.order.status', entityType: 'Order', entityId: id, before, after: { status: body.status, note: body.note ?? null, estimatedDeliveryDate: body.estimatedDeliveryDate ?? null } });
    return orderDetail(id);
  });

  app.post('/orders/:id/cancel', { preHandler: ORDERS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { reason } = parseBody(reasonBody, req);
    return cancelOrderAsAdmin(req, id, reason);
  });
};
