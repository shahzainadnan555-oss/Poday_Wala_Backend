/**
 * Projects - quotations: Poday Wala staff submission/revision/withdrawal (house team), customer view, acceptance
 * (creates the booking + milestones) and rejection. OWNER: PROJECTS.
 *
 * All totals are computed here from the line items (ARCHITECTURE.md §2 rule 3): client totals are ignored.
 */
import { addDays, addMonths } from 'date-fns';

import { prisma, type Prisma, type ProjectStatus, type QuotationStatus, type Tx } from '../../lib/db';
import { AppError, badRequest, conflict, notFound } from '../../lib/errors';
import { assertRupees, formatPKR, MAX_RUPEES } from '../../lib/money';
import { withUniqueRef } from '../../lib/refs';
import { getSetting } from '../../lib/settings';
import { resolveCommissionRateBps } from '../finance/commission';
import { getHouse } from '../../lib/house';
import { inviteHouseTeam } from './house-team';
import { ACTIVE_QUOTATION_STATUSES, OPEN_FOR_QUOTES, OPEN_INVITE_STATUSES, QUOTATION_KIND_LABEL } from './constants';
import { isQuotationExpired, quotationInclude, toQuotationDTO, type QuotationDTO } from './dto';
import { notifyHouseStaff, sendNotice } from './notifications';
import { lockProjectRow, requireProjectTransition, transitionProject } from './status';
import type { QuotationInput } from './schemas';

const TX_OPTIONS = { timeout: 20_000, maxWait: 10_000 } as const;
const DAY_MS = 86_400_000;
const KARACHI_OFFSET_MS = 5 * 3_600_000; // Pakistan has no daylight saving time.

/** Last millisecond of the Pakistan calendar day containing `date`. */
export function endOfKarachiDay(date: Date): Date {
  const shifted = date.getTime() + KARACHI_OFFSET_MS;
  const dayStart = Math.floor(shifted / DAY_MS) * DAY_MS;
  return new Date(dayStart + DAY_MS - 1 - KARACHI_OFFSET_MS);
}

/** First millisecond of the Pakistan calendar day containing `date`. */
export function startOfKarachiDay(date: Date): Date {
  const shifted = date.getTime() + KARACHI_OFFSET_MS;
  return new Date(Math.floor(shifted / DAY_MS) * DAY_MS - KARACHI_OFFSET_MS);
}

// ---------------------------------------------------------------------------------------------------
// Totals (server truth)
// ---------------------------------------------------------------------------------------------------

/** A line item with its server-computed total. */
export interface ComputedLineItem {
  type: QuotationInput['lineItems'][number]['type'];
  description: string;
  quantity: number;
  unitLabel: string | null;
  unitPrice: number;
  total: number;
  sortOrder: number;
}

/** Server-computed quotation totals. */
export interface QuotationTotals {
  lineItems: ComputedLineItem[];
  materialCost: number;
  labourCost: number;
  transportCost: number;
  otherCharges: number;
  subtotal: number;
  discount: number;
  total: number;
}

/** quantity (≤ 3 decimals) × unit price, rounded half-up to whole rupees, with exact integer arithmetic. */
export function lineTotal(quantity: number, unitPrice: number): number {
  const milli = BigInt(Math.round(quantity * 1000));
  const value = Number((milli * BigInt(unitPrice) + 500n) / 1000n);
  return value;
}

/** Computes every total from the line items (client totals are never trusted). Throws 400 on impossible totals. */
/** A line item as entered by the professional (totals are computed here). */
export interface LineItemInput {
  type: QuotationInput['lineItems'][number]['type'];
  description: string;
  quantity: number;
  unitLabel?: string | null | undefined;
  unitPrice: number;
}

export function computeQuotationTotals(lineItems: readonly LineItemInput[], discount: number): QuotationTotals {
  const items: ComputedLineItem[] = lineItems.map((item, index) => {
    const total = lineTotal(item.quantity, item.unitPrice);
    if (total > MAX_RUPEES) {
      throw badRequest('A line item total is too large.', { fields: { [`lineItems.${index}.quantity`]: 'This line total is too large.' } });
    }
    return {
      type: item.type,
      description: item.description,
      quantity: item.quantity,
      unitLabel: item.unitLabel ?? null,
      unitPrice: item.unitPrice,
      total,
      sortOrder: index,
    };
  });
  const sumOf = (type: ComputedLineItem['type']) => items.filter((i) => i.type === type).reduce((sum, i) => sum + i.total, 0);
  const materialCost = sumOf('MATERIAL');
  const labourCost = sumOf('LABOUR');
  const transportCost = sumOf('TRANSPORT');
  const otherCharges = sumOf('OTHER');
  const subtotal = materialCost + labourCost + transportCost + otherCharges;
  if (subtotal > MAX_RUPEES) throw badRequest('The quotation total is too large.', { fields: { lineItems: 'The quotation total is too large.' } });
  if (discount > subtotal) {
    throw badRequest(`The discount cannot be more than the subtotal (${formatPKR(subtotal)}).`, {
      fields: { discount: `The discount cannot be more than ${formatPKR(subtotal)}.` },
    });
  }
  const total = subtotal - discount;
  if (total <= 0) throw badRequest('The quotation total must be more than Rs 0.', { fields: { lineItems: 'The quotation total must be more than Rs 0.' } });
  assertRupees(total, 'quotation total');
  return { lineItems: items, materialCost, labourCost, transportCost, otherCharges, subtotal, discount, total };
}

/** Validates milestones (sum = total) and dates; returns normalised values. */
async function prepareQuotation(input: QuotationInput, now: Date) {
  const totals = computeQuotationTotals(input.lineItems, input.discount);
  if (input.paymentPlan === 'MILESTONES') {
    const sum = (input.milestones ?? []).reduce((acc, m) => acc + m.amount, 0);
    if (sum !== totals.total) {
      throw badRequest(`Milestone amounts must add up to the quotation total (${formatPKR(totals.total)}).`, {
        fields: { milestones: `Milestones add up to ${formatPKR(sum)}, but the total is ${formatPKR(totals.total)}.` },
      });
    }
  }
  const defaultDays = await getSetting('quotations.defaultValidityDays');
  const validUntil = endOfKarachiDay(input.validUntil ?? addDays(now, defaultDays));
  if (validUntil.getTime() <= now.getTime() + 3_600_000) {
    throw badRequest('The validity date must be in the future.', { fields: { validUntil: 'Choose a date in the future.' } });
  }
  if (validUntil.getTime() > now.getTime() + 91 * DAY_MS) {
    throw badRequest('A quotation can be valid for at most 90 days.', { fields: { validUntil: 'Choose a date within 90 days.' } });
  }
  if (input.proposedStartDate && input.proposedStartDate.getTime() < startOfKarachiDay(now).getTime()) {
    throw badRequest('The proposed start date cannot be in the past.', { fields: { proposedStartDate: 'Choose today or a later date.' } });
  }
  return { totals, validUntil };
}

type PreparedQuotation = Awaited<ReturnType<typeof prepareQuotation>>;

function quotationColumns(input: QuotationInput, prepared: PreparedQuotation) {
  const { totals, validUntil } = prepared;
  return {
    serviceDescription: input.serviceDescription,
    materialCost: totals.materialCost,
    labourCost: totals.labourCost,
    transportCost: totals.transportCost,
    otherCharges: totals.otherCharges,
    otherChargesNote: input.otherChargesNote ?? null,
    discount: totals.discount,
    total: totals.total,
    estimatedDays: input.estimatedDays,
    proposedStartDate: input.proposedStartDate ?? null,
    validUntil,
    terms: input.terms ?? null,
    notes: input.notes ?? null,
    paymentPlan: input.paymentPlan,
    isRecurring: input.isRecurring,
    recurrenceInterval: input.isRecurring ? (input.recurrenceInterval ?? 'MONTHLY') : null,
    visitsPerCycle: input.isRecurring ? (input.visitsPerCycle ?? null) : null,
  } satisfies Prisma.QuotationUncheckedUpdateInput;
}

function snapshotOf(revision: number, input: QuotationInput, prepared: PreparedQuotation, submittedAt: Date): Prisma.InputJsonValue {
  const { totals, validUntil } = prepared;
  return {
    revision,
    submittedAt: submittedAt.toISOString(),
    serviceDescription: input.serviceDescription,
    lineItems: totals.lineItems.map((item) => ({
      type: item.type,
      description: item.description,
      quantity: item.quantity,
      unitLabel: item.unitLabel,
      unitPrice: item.unitPrice,
      total: item.total,
    })),
    breakdown: {
      materialCost: totals.materialCost,
      labourCost: totals.labourCost,
      transportCost: totals.transportCost,
      otherCharges: totals.otherCharges,
      otherChargesNote: input.otherChargesNote ?? null,
      subtotal: totals.subtotal,
      discount: totals.discount,
      total: totals.total,
    },
    estimatedDays: input.estimatedDays,
    proposedStartDate: input.proposedStartDate?.toISOString() ?? null,
    validUntil: validUntil.toISOString(),
    terms: input.terms ?? null,
    notes: input.notes ?? null,
    paymentPlan: input.paymentPlan,
    milestones: (input.milestones ?? []).map((m, index) => ({
      sequence: index + 1,
      title: m.title,
      description: m.description ?? null,
      amount: m.amount,
      dueAfterDays: m.dueAfterDays ?? null,
    })),
    recurring: input.isRecurring ? { interval: input.recurrenceInterval ?? 'MONTHLY', visitsPerCycle: input.visitsPerCycle ?? null } : null,
  };
}

async function writeChildren(tx: Tx, quotationId: string, input: QuotationInput, prepared: PreparedQuotation): Promise<void> {
  await tx.quotationLineItem.deleteMany({ where: { quotationId } });
  await tx.quotationMilestone.deleteMany({ where: { quotationId } });
  await tx.quotationLineItem.createMany({ data: prepared.totals.lineItems.map((item) => ({ ...item, quotationId })) });
  if (input.paymentPlan === 'MILESTONES' && input.milestones?.length) {
    await tx.quotationMilestone.createMany({
      data: input.milestones.map((m, index) => ({
        quotationId,
        sequence: index + 1,
        title: m.title,
        description: m.description ?? null,
        amount: m.amount,
        dueAfterDays: m.dueAfterDays ?? null,
      })),
    });
  }
}

/** QUOTATIONS_RECEIVED → AWAITING_QUOTATIONS when no active quotation is left. */
async function revertWhenNoActiveQuotations(tx: Tx, projectId: string, actorUserId: string | null, note: string): Promise<void> {
  const active = await tx.quotation.count({ where: { projectId, status: { in: [...ACTIVE_QUOTATION_STATUSES] } } });
  if (active === 0) await transitionProject(tx, { projectId, from: ['QUOTATIONS_RECEIVED'], to: 'AWAITING_QUOTATIONS', actorUserId, note });
}

async function loadQuotationDTO(quotationId: string, projectStatus?: ProjectStatus): Promise<QuotationDTO> {
  const row = await prisma.quotation.findUniqueOrThrow({ where: { id: quotationId }, include: quotationInclude });
  return toQuotationDTO(row, projectStatus ? { projectStatus } : {});
}

// ---------------------------------------------------------------------------------------------------
// Poday Wala side (staff act on the house team profile)
// ---------------------------------------------------------------------------------------------------

/** The quoting profile (the house team) and the staff member acting for it. */
export interface QuotingActor {
  profile: { id: string; displayName: string };
  actorUserId: string;
}

/** Resolves the house team profile for a staff action. */
async function houseActor(staffUserId: string): Promise<QuotingActor> {
  const house = await getHouse();
  const profile = await prisma.professionalProfile.findUniqueOrThrow({ where: { id: house.teamProfileId }, select: { id: true, displayName: true } });
  return { profile, actorUserId: staffUserId };
}

/** Ensures the invite exists (the house invite is created for legacy projects) and returns its id. */
async function inviteFor(tx: Tx, projectId: string, professionalId: string, now: Date): Promise<{ inviteId: string }> {
  const house = await getHouse(tx);
  if (house.teamProfileId === professionalId) return inviteHouseTeam(tx, projectId, now);
  const invite = await tx.projectInvite.findUnique({ where: { projectId_professionalId: { projectId, professionalId } } });
  if (!invite) throw notFound('Request not found.');
  return { inviteId: invite.id };
}

/**
 * The first quotation of a project (or a re-submission after withdrawal / decline / expiry). One quotation per
 * project (@@unique(projectId, professionalId)) - an active one answers 409 QUOTATION_EXISTS (revise it).
 */
export async function submitQuotationForProfile(actor: QuotingActor, projectId: string, input: QuotationInput): Promise<QuotationDTO> {
  const { profile, actorUserId } = actor;
  const now = new Date();
  const prepared = await prepareQuotation(input, now);
  const result = await prisma.$transaction(async (tx) => {
    await lockProjectRow(tx, projectId);
    const project = await tx.project.findUnique({ where: { id: projectId }, select: { id: true, title: true, status: true, customerId: true } });
    if (!project || project.status === 'DRAFT') throw notFound('Request not found.');
    if (project.customerId === actorUserId) throw conflict('You cannot quote on your own request.');
    if (!OPEN_FOR_QUOTES.includes(project.status)) {
      throw new AppError('INVALID_TRANSITION', 'This request is no longer open for a quotation.', { statusCode: 409 });
    }
    const { inviteId } = await inviteFor(tx, projectId, profile.id, now);
    const existing = await tx.quotation.findUnique({ where: { projectId_professionalId: { projectId, professionalId: profile.id } } });
    let quotationId: string;
    let revised = false;
    if (existing) {
      if (ACTIVE_QUOTATION_STATUSES.includes(existing.status)) {
        throw new AppError('QUOTATION_EXISTS', 'A quotation was already sent for this request. Revise it instead.', { statusCode: 409, details: { quotationId: existing.id } });
      }
      if (existing.status === 'ACCEPTED') throw new AppError('INVALID_TRANSITION', 'The quotation for this request was already accepted.', { statusCode: 409 });
      const revision = existing.revision + 1;
      await tx.quotation.update({
        where: { id: existing.id },
        data: { ...quotationColumns(input, prepared), status: 'REVISED', revision, submittedAt: now, withdrawnAt: null, rejectedAt: null, rejectionReason: null },
      });
      await writeChildren(tx, existing.id, input, prepared);
      await tx.quotationRevision.create({ data: { quotationId: existing.id, revision, snapshot: snapshotOf(revision, input, prepared, now) } });
      quotationId = existing.id;
      revised = true;
    } else {
      const created = await withUniqueRef('QTN', (ref) =>
        tx.quotation.create({
          data: { ...quotationColumns(input, prepared), ref, projectId, professionalId: profile.id, status: 'SUBMITTED', revision: 1, submittedAt: now },
          select: { id: true },
        }),
      );
      await writeChildren(tx, created.id, input, prepared);
      await tx.quotationRevision.create({ data: { quotationId: created.id, revision: 1, snapshot: snapshotOf(1, input, prepared, now) } });
      quotationId = created.id;
    }
    await tx.projectInvite.update({ where: { id: inviteId }, data: { status: 'QUOTED', respondedAt: now, viewedAt: now } });
    await transitionProject(tx, { projectId, from: ['AWAITING_QUOTATIONS'], to: 'QUOTATIONS_RECEIVED', actorUserId, note: 'Poday Wala sent your quotation.' });
    return { quotationId, revised, project };
  }, TX_OPTIONS);

  await sendNotice(result.project.customerId, {
    type: result.revised ? 'QUOTATION_REVISED' : 'QUOTATION_RECEIVED',
    title: result.revised ? 'Updated quotation' : 'Your quotation is ready',
    body: `Poday Wala sent your quotation of ${formatPKR(prepared.totals.total)} for "${result.project.title}".`,
    route: `/quotation/${result.quotationId}`,
    data: { projectId, quotationId: result.quotationId },
  });
  return loadQuotationDTO(result.quotationId, 'QUOTATIONS_RECEIVED');
}

/** Revises a quotation before acceptance (revision++, snapshot, status REVISED; also after the customer declined it). */
export async function reviseQuotationForProfile(actor: QuotingActor, quotationId: string, input: QuotationInput): Promise<QuotationDTO> {
  const { profile, actorUserId } = actor;
  const now = new Date();
  const prepared = await prepareQuotation(input, now);
  const owned = await prisma.quotation.findFirst({ where: { id: quotationId, professionalId: profile.id }, select: { projectId: true } });
  if (!owned) throw notFound('Quotation not found.');
  const result = await prisma.$transaction(async (tx) => {
    await lockProjectRow(tx, owned.projectId);
    const quotation = await tx.quotation.findUniqueOrThrow({ where: { id: quotationId } });
    const project = await tx.project.findUniqueOrThrow({ where: { id: quotation.projectId }, select: { id: true, title: true, status: true, customerId: true } });
    if (quotation.status === 'ACCEPTED') throw new AppError('INVALID_TRANSITION', 'This quotation was accepted and can no longer be changed.', { statusCode: 409 });
    if (!OPEN_FOR_QUOTES.includes(project.status)) throw new AppError('INVALID_TRANSITION', 'This request is no longer open for a quotation.', { statusCode: 409 });
    const { inviteId } = await inviteFor(tx, project.id, profile.id, now);
    const revision = quotation.revision + 1;
    await tx.quotation.update({
      where: { id: quotationId },
      data: { ...quotationColumns(input, prepared), status: 'REVISED', revision, submittedAt: now, withdrawnAt: null, rejectedAt: null, rejectionReason: null },
    });
    await writeChildren(tx, quotationId, input, prepared);
    await tx.quotationRevision.create({ data: { quotationId, revision, snapshot: snapshotOf(revision, input, prepared, now) } });
    await tx.projectInvite.update({ where: { id: inviteId }, data: { status: 'QUOTED', respondedAt: now } });
    await transitionProject(tx, { projectId: project.id, from: ['AWAITING_QUOTATIONS'], to: 'QUOTATIONS_RECEIVED', actorUserId, note: 'Poday Wala sent an updated quotation.' });
    return { project, revision };
  }, TX_OPTIONS);

  await sendNotice(result.project.customerId, {
    type: 'QUOTATION_REVISED',
    title: 'Quotation updated',
    body: `Poday Wala updated your quotation for "${result.project.title}" to ${formatPKR(prepared.totals.total)}.`,
    route: `/quotation/${quotationId}`,
    data: { projectId: result.project.id, quotationId, revision: result.revision },
  });
  return loadQuotationDTO(quotationId, 'QUOTATIONS_RECEIVED');
}

/** Withdraws an unaccepted quotation. Repeating it returns the quotation unchanged. */
export async function withdrawQuotationForProfile(actor: QuotingActor, quotationId: string, reason?: string): Promise<QuotationDTO> {
  const { profile, actorUserId } = actor;
  const owned = await prisma.quotation.findFirst({ where: { id: quotationId, professionalId: profile.id }, select: { projectId: true } });
  if (!owned) throw notFound('Quotation not found.');
  const result = await prisma.$transaction(async (tx) => {
    await lockProjectRow(tx, owned.projectId);
    const quotation = await tx.quotation.findUniqueOrThrow({ where: { id: quotationId } });
    const project = await tx.project.findUniqueOrThrow({ where: { id: quotation.projectId }, select: { id: true, title: true, status: true, customerId: true } });
    if (quotation.status === 'WITHDRAWN') return { project, changed: false };
    if (!ACTIVE_QUOTATION_STATUSES.includes(quotation.status)) {
      throw new AppError('INVALID_TRANSITION', quotation.status === 'ACCEPTED' ? 'This quotation was accepted. Cancel the job instead.' : 'This quotation can no longer be withdrawn.', { statusCode: 409 });
    }
    const now = new Date();
    await tx.quotation.update({ where: { id: quotationId }, data: { status: 'WITHDRAWN', withdrawnAt: now } });
    await tx.projectInvite.updateMany({ where: { projectId: project.id, professionalId: profile.id, status: 'QUOTED' }, data: { status: 'VIEWED' } });
    await revertWhenNoActiveQuotations(tx, project.id, actorUserId, reason ? `Poday Wala withdrew the quotation: ${reason}` : 'Poday Wala withdrew the quotation.');
    return { project, changed: true };
  }, TX_OPTIONS);
  if (result.changed) {
    await sendNotice(result.project.customerId, {
      type: 'QUOTATION_WITHDRAWN',
      title: 'Quotation withdrawn',
      body: `Poday Wala withdrew the quotation for "${result.project.title}".${reason ? ` ${reason}` : ''}`,
      route: `/project/${result.project.id}`,
      data: { projectId: result.project.id, quotationId },
    });
  }
  return loadQuotationDTO(quotationId);
}

/** Staff: POST /admin/projects/:id/quotation. */
export async function submitHouseQuotation(staffUserId: string, projectId: string, input: QuotationInput): Promise<QuotationDTO> {
  return submitQuotationForProfile(await houseActor(staffUserId), projectId, input);
}

/** Staff: PUT /admin/quotations/:id. */
export async function reviseHouseQuotation(staffUserId: string, quotationId: string, input: QuotationInput): Promise<QuotationDTO> {
  return reviseQuotationForProfile(await houseActor(staffUserId), quotationId, input);
}

/** Staff: POST /admin/quotations/:id/withdraw. */
export async function withdrawHouseQuotation(staffUserId: string, quotationId: string, reason?: string): Promise<QuotationDTO> {
  return withdrawQuotationForProfile(await houseActor(staffUserId), quotationId, reason);
}

/** Revision history entry. */
export interface QuotationRevisionDTO {
  revision: number;
  total: number | null;
  submittedAt: string;
}

/** GET /pro/quotations/:id and GET /quotations/:id payload. */
export interface QuotationDetailDTO extends QuotationDTO {
  project: { id: string; ref: string; title: string; status: ProjectStatus };
  revisions: QuotationRevisionDTO[];
  viewer: 'CUSTOMER' | 'PROFESSIONAL';
  bookingId: string | null;
}

async function quotationDetail(quotationId: string, viewer: 'CUSTOMER' | 'PROFESSIONAL'): Promise<QuotationDetailDTO> {
  const row = await prisma.quotation.findUniqueOrThrow({
    where: { id: quotationId },
    include: {
      ...quotationInclude,
      project: { select: { id: true, ref: true, title: true, status: true } },
      revisions: { orderBy: { revision: 'desc' }, select: { revision: true, snapshot: true, createdAt: true } },
      booking: { select: { id: true } },
    },
  });
  return {
    ...toQuotationDTO(row, { projectStatus: row.project.status }),
    project: row.project,
    revisions: row.revisions.map((r) => {
      const snapshot = r.snapshot as { breakdown?: { total?: unknown } } | null;
      const total = typeof snapshot?.breakdown?.total === 'number' ? snapshot.breakdown.total : null;
      return { revision: r.revision, total, submittedAt: r.createdAt.toISOString() };
    }),
    viewer,
    bookingId: row.booking?.id ?? null,
  };
}

/** GET /quotations/:id - the project's customer or the professional who wrote it; anyone else gets 404. */
export async function getQuotationForUser(userId: string, quotationId: string): Promise<QuotationDetailDTO> {
  const row = await prisma.quotation.findUnique({
    where: { id: quotationId },
    select: { project: { select: { customerId: true } }, professional: { select: { userId: true } } },
  });
  if (!row) throw notFound('Quotation not found.');
  if (row.project.customerId === userId) return quotationDetail(quotationId, 'CUSTOMER');
  if (row.professional.userId === userId) return quotationDetail(quotationId, 'PROFESSIONAL');
  throw notFound('Quotation not found.');
}

// ---------------------------------------------------------------------------------------------------
// Customer side
// ---------------------------------------------------------------------------------------------------

/** GET /projects/:id/quotations payload. */
export interface QuotationComparisonDTO {
  project: { id: string; ref: string; title: string; status: ProjectStatus };
  /** "Poday Wala quotation" */
  label: string;
  summary: { totalCount: number; activeCount: number };
  /** The single Poday Wala quotation (0 or 1 element). */
  items: QuotationDTO[];
}

/** GET /projects/:id/quotations - the project's Poday Wala quotation (withdrawn ones hidden; at most one item). */
export async function compareQuotations(customerId: string, projectId: string): Promise<QuotationComparisonDTO> {
  const project = await prisma.project.findFirst({ where: { id: projectId, customerId }, select: { id: true, ref: true, title: true, status: true } });
  if (!project) throw notFound('Project not found.');
  const now = new Date();
  const rows = await prisma.quotation.findMany({ where: { projectId, status: { not: 'WITHDRAWN' } }, include: quotationInclude, orderBy: { updatedAt: 'desc' }, take: 1 });
  const active = rows.filter((q) => ACTIVE_QUOTATION_STATUSES.includes(q.status) && !isQuotationExpired(q, now));
  return {
    project,
    label: QUOTATION_KIND_LABEL,
    summary: { totalCount: rows.length, activeCount: active.length },
    items: rows.map((q) => toQuotationDTO(q, { projectStatus: project.status, now })),
  };
}

/** Where to pay after accepting a quotation. */
export interface AcceptPaymentDTO {
  purpose: 'BOOKING' | 'MILESTONE';
  referenceId: string;
  amount: number;
  route: string;
}

/**
 * POST /quotations/:id/accept - one transaction: quotation ACCEPTED, other active quotations REJECTED,
 * open invites closed, booking AWAITING_PAYMENT with the commission snapshot, milestones created,
 * project QUOTATIONS_RECEIVED → PROFESSIONAL_SELECTED → AWAITING_PAYMENT. Repeating it returns the same booking.
 */
export async function acceptQuotation(customerId: string, quotationId: string): Promise<{ bookingId: string; payment: AcceptPaymentDTO }> {
  const head = await prisma.quotation.findUnique({ where: { id: quotationId }, select: { projectId: true, project: { select: { customerId: true } } } });
  if (!head || head.project.customerId !== customerId) throw notFound('Quotation not found.');

  const result = await prisma.$transaction(async (tx) => {
    await lockProjectRow(tx, head.projectId);
    const quotation = await tx.quotation.findUniqueOrThrow({
      where: { id: quotationId },
      include: { milestones: { orderBy: { sequence: 'asc' } }, professional: { select: { id: true, userId: true, displayName: true, user: { select: { status: true } } } } },
    });
    const project = await tx.project.findUniqueOrThrow({
      where: { id: head.projectId },
      include: { categories: { select: { categoryId: true } }, services: { select: { service: { select: { subcategoryId: true } } } } },
    });

    if (quotation.status === 'ACCEPTED') {
      const existing = await tx.booking.findUnique({ where: { quotationId }, select: { id: true } });
      if (existing) return { bookingId: existing.id, created: false as const };
    }
    if (!ACTIVE_QUOTATION_STATUSES.includes(quotation.status)) {
      const messages: Partial<Record<QuotationStatus, string>> = {
        WITHDRAWN: 'Poday Wala withdrew this quotation.',
        REJECTED: 'This quotation was declined.',
        EXPIRED: 'This quotation has expired. Message Poday Wala for an updated quotation.',
      };
      throw new AppError(quotation.status === 'EXPIRED' ? 'QUOTATION_EXPIRED' : 'CONFLICT', messages[quotation.status] ?? 'This quotation can no longer be accepted.', {
        statusCode: 409,
      });
    }
    const now = new Date();
    if (quotation.validUntil.getTime() <= now.getTime()) {
      throw new AppError('QUOTATION_EXPIRED', 'This quotation has expired. Message Poday Wala for an updated quotation.', { statusCode: 409 });
    }
    if (!OPEN_FOR_QUOTES.includes(project.status)) throw conflict('This quotation was already accepted.');
    const bookingExists = await tx.booking.findUnique({ where: { projectId: project.id }, select: { id: true } });
    if (bookingExists) throw conflict('This quotation was already accepted.');

    const commissionRateBps = await resolveCommissionRateBps(
      {
        kind: 'SERVICE',
        professionalId: quotation.professionalId,
        categoryIds: project.categories.map((c) => c.categoryId),
        subcategoryIds: project.services.map((s) => s.service.subcategoryId).filter((id): id is string => id !== null),
        projectSource: project.source,
        at: now,
      },
      tx,
    );

    await tx.quotation.update({ where: { id: quotationId }, data: { status: 'ACCEPTED', acceptedAt: now } });
    const rejected = await tx.quotation.findMany({
      where: { projectId: project.id, id: { not: quotationId }, status: { in: [...ACTIVE_QUOTATION_STATUSES] } },
      select: { id: true, professional: { select: { userId: true } } },
    });
    await tx.quotation.updateMany({
      where: { id: { in: rejected.map((r) => r.id) } },
      data: { status: 'REJECTED', rejectedAt: now, rejectionReason: 'The customer selected another professional.' },
    });
    await tx.projectInvite.updateMany({ where: { projectId: project.id, status: { in: [...OPEN_INVITE_STATUSES] } }, data: { status: 'EXPIRED', respondedAt: now } });

    const recurring = quotation.isRecurring;
    const start = quotation.proposedStartDate;
    const milestones: Prisma.MilestoneCreateWithoutBookingInput[] = recurring
      ? [
          {
            sequence: 1,
            title: 'Month 1',
            description: quotation.visitsPerCycle ? `${quotation.visitsPerCycle} visit${quotation.visitsPerCycle === 1 ? '' : 's'} this month` : 'First month of maintenance',
            amount: quotation.total,
            status: 'AWAITING_PAYMENT',
            dueDate: start,
            cycleStart: start,
            cycleEnd: start ? addMonths(start, 1) : null,
          },
        ]
      : quotation.paymentPlan === 'MILESTONES' && quotation.milestones.length > 0
        ? quotation.milestones.map((m, index) => ({
            sequence: index + 1,
            title: m.title,
            description: m.description,
            amount: m.amount,
            status: index === 0 ? ('AWAITING_PAYMENT' as const) : ('PENDING' as const),
            dueDate: start && m.dueAfterDays !== null ? addDays(start, m.dueAfterDays) : null,
          }))
        : [{ sequence: 1, title: 'Full payment', description: 'The full amount, paid upfront.', amount: quotation.total, status: 'AWAITING_PAYMENT' }];
    const milestoneSum = milestones.reduce((sum, m) => sum + m.amount, 0);
    if (milestoneSum !== quotation.total) throw new Error(`Milestones (${milestoneSum}) do not add up to the quotation total (${quotation.total})`);

    const booking = await withUniqueRef('BKG', (ref) =>
      tx.booking.create({
        data: {
          ref,
          projectId: project.id,
          quotationId,
          customerId,
          professionalId: quotation.professionalId,
          totalAmount: quotation.total,
          commissionRateBps,
          paymentPlan: quotation.paymentPlan,
          status: 'AWAITING_PAYMENT',
          isRecurring: recurring,
          recurrenceInterval: recurring ? (quotation.recurrenceInterval ?? 'MONTHLY') : null,
          visitsPerCycle: recurring ? quotation.visitsPerCycle : null,
          cycleAmount: recurring ? quotation.total : null,
          milestones: { create: milestones },
        },
        select: { id: true },
      }),
    );
    await tx.project.update({ where: { id: project.id }, data: { selectedQuotationId: quotationId } });
    await requireProjectTransition(
      tx,
      {
        projectId: project.id,
        from: ['QUOTATIONS_RECEIVED', 'AWAITING_QUOTATIONS'],
        to: 'PROFESSIONAL_SELECTED',
        actorUserId: customerId,
        note: `You accepted the Poday Wala quotation (${formatPKR(quotation.total)}).`,
      },
      'This quotation was already accepted.',
    );
    await requireProjectTransition(
      tx,
      { projectId: project.id, from: ['PROFESSIONAL_SELECTED'], to: 'AWAITING_PAYMENT', actorUserId: null },
      'This project could not be updated. Please try again.',
    );
    return {
      bookingId: booking.id,
      created: true as const,
      title: project.title,
      total: quotation.total,
      projectId: project.id,
    };
  }, TX_OPTIONS);

  if (result.created) {
    await notifyHouseStaff(
      {
        type: 'QUOTATION_ACCEPTED',
        title: 'Quotation accepted',
        body: `The customer accepted the quotation of ${formatPKR(result.total)} for "${result.title}". We will tell you as soon as they pay.`,
        route: `/admin/jobs/${result.bookingId}`,
        data: { bookingId: result.bookingId, projectId: result.projectId, quotationId },
      },
      { projectId: result.projectId },
    );
  }

  const booking = await prisma.booking.findUniqueOrThrow({
    where: { id: result.bookingId },
    include: { milestones: { orderBy: { sequence: 'asc' } } },
  });
  const first = booking.milestones.find((m) => m.status === 'AWAITING_PAYMENT') ?? booking.milestones[0];
  if (!first) throw new Error('Booking has no milestones');
  const purpose: AcceptPaymentDTO['purpose'] = booking.paymentPlan === 'FULL_UPFRONT' && !booking.isRecurring ? 'BOOKING' : 'MILESTONE';
  const referenceId = purpose === 'BOOKING' ? booking.id : first.id;
  return {
    bookingId: booking.id,
    payment: {
      purpose,
      referenceId,
      amount: purpose === 'BOOKING' ? booking.totalAmount : first.amount,
      route: `/pay?purpose=${purpose}&referenceId=${referenceId}&returnTo=${encodeURIComponent(`/booking/${booking.id}`)}`,
    },
  };
}

/** POST /quotations/:id/reject { reason }. Repeating it returns the quotation unchanged. */
export async function rejectQuotation(customerId: string, quotationId: string, reason: string): Promise<QuotationDetailDTO> {
  const head = await prisma.quotation.findUnique({ where: { id: quotationId }, select: { projectId: true, project: { select: { customerId: true } } } });
  if (!head || head.project.customerId !== customerId) throw notFound('Quotation not found.');
  const outcome = await prisma.$transaction(async (tx) => {
    await lockProjectRow(tx, head.projectId);
    const quotation = await tx.quotation.findUniqueOrThrow({
      where: { id: quotationId },
      select: { status: true, project: { select: { id: true, ref: true, title: true } } },
    });
    if (quotation.status === 'REJECTED') return null;
    if (!ACTIVE_QUOTATION_STATUSES.includes(quotation.status)) throw conflict('This quotation can no longer be declined.');
    await tx.quotation.update({ where: { id: quotationId }, data: { status: 'REJECTED', rejectedAt: new Date(), rejectionReason: reason } });
    await revertWhenNoActiveQuotations(tx, quotation.project.id, customerId, 'You declined a quotation.');
    return quotation;
  }, TX_OPTIONS);
  if (outcome) {
    await notifyHouseStaff(
      {
        type: 'QUOTATION_REJECTED',
        title: 'Quotation declined',
        body: `The customer declined the quotation for ${outcome.project.ref} "${outcome.project.title}". Reason: ${reason}. Revise it and send it again.`,
        route: `/admin/requests/${outcome.project.id}`,
        data: { projectId: outcome.project.id, quotationId },
      },
      { projectId: outcome.project.id },
    );
  }
  return quotationDetail(quotationId, 'CUSTOMER');
}

// ---------------------------------------------------------------------------------------------------
// Background: expiry
// ---------------------------------------------------------------------------------------------------

/** Marks quotations past `validUntil` as EXPIRED (batch of 200) and notifies their professionals. */
export async function expireDueQuotations(now = new Date()): Promise<number> {
  const due = await prisma.quotation.findMany({
    where: { status: { in: [...ACTIVE_QUOTATION_STATUSES] }, validUntil: { lte: now } },
    select: { id: true, projectId: true },
    orderBy: { validUntil: 'asc' },
    take: 200,
  });
  let expired = 0;
  for (const item of due) {
    const outcome = await prisma.$transaction(async (tx) => {
      await lockProjectRow(tx, item.projectId);
      const updated = await tx.quotation.updateMany({
        where: { id: item.id, status: { in: [...ACTIVE_QUOTATION_STATUSES] }, validUntil: { lte: now } },
        data: { status: 'EXPIRED' },
      });
      if (updated.count === 0) return null;
      await revertWhenNoActiveQuotations(tx, item.projectId, null, 'A quotation expired.');
      return tx.quotation.findUniqueOrThrow({
        where: { id: item.id },
        select: { project: { select: { title: true, ref: true } } },
      });
    }, TX_OPTIONS);
    if (!outcome) continue;
    expired += 1;
    await notifyHouseStaff(
      {
        type: 'QUOTATION_EXPIRED',
        title: 'Quotation expired',
        body: `The quotation for ${outcome.project.ref} "${outcome.project.title}" expired without an answer. Follow up or send an updated quotation.`,
        route: `/admin/requests/${item.projectId}`,
        data: { projectId: item.projectId, quotationId: item.id },
      },
      { projectId: item.projectId },
    );
  }
  return expired;
}
