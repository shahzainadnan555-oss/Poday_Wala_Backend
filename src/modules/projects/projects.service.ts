/**
 * Projects - customer project requests: drafts, submission (routed to the Poday Wala team), edits,
 * cancellation; staff request handling (assign, site visit, decline). OWNER: WS2.
 *
 * SINGLE-VENDOR: matching is gone - a submitted request gets one ProjectInvite for the house team
 * (inviteHouseTeam) and staff are notified (NEW_SERVICE_REQUEST → /admin/requests/:id).
 *
 * Other slices create DRAFT projects with {@link createDraftProject} (AI "Get this design installed",
 * cost estimator) and then open `/request/new?projectId=<id>`; the customer completes and submits it here.
 */
import { prisma, Prisma, type Db, type ProjectPhotoKind, type ProjectSource, type ProjectStatus, type PropertyType, type Tx } from '../../lib/db';
import { AppError, badRequest, conflict, notFound, phoneVerificationRequired } from '../../lib/errors';
import { paginate, type Paginated } from '../../lib/http';
import { withUniqueRef } from '../../lib/refs';
import { getSetting } from '../../lib/settings';
import { assertMediaListOwnedBy } from '../media/service';
import { requireCustomerProject } from './access';
import { ACTIVE_QUOTATION_STATUSES, CLOSED_PROJECT_STATUSES, OPEN_FOR_QUOTES, OPEN_INVITE_STATUSES, PRE_PAYMENT_PROJECT_STATUSES } from './constants';
import { loadCustomerProjectExtras, projectDetailInclude, projectListInclude, toProjectDetail, toProjectSummary, type ProjectDetailDTO, type ProjectSummaryDTO } from './dto';
import { inviteHouseTeam } from './house-team';
import { notifyHouseStaff, sendNotice } from './notifications';
import { lockProjectRow, recordProjectNote, requireProjectTransition, transitionBooking } from './status';
import type { CreateProjectInput, UpdateProjectInput } from './schemas';

const TX_OPTIONS = { timeout: 20_000, maxWait: 10_000 } as const;

// ---------------------------------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------------------------------

async function assertCategories(db: Db, categoryIds: readonly string[]): Promise<void> {
  const unique = [...new Set(categoryIds)];
  const found = await db.category.count({ where: { id: { in: unique }, active: true } });
  if (found !== unique.length) {
    throw badRequest('Choose valid types of work.', { fields: { categoryIds: 'One of the selected types of work is not available.' } });
  }
}

async function assertServices(db: Db, serviceIds: readonly string[], categoryIds: readonly string[]): Promise<void> {
  const unique = [...new Set(serviceIds)];
  if (unique.length === 0) return;
  const services = await db.service.findMany({ where: { id: { in: unique }, active: true }, select: { categoryId: true } });
  if (services.length !== unique.length || services.some((s) => !categoryIds.includes(s.categoryId))) {
    throw badRequest('A selected service does not match the chosen types of work.', {
      fields: { serviceIds: 'Choose services from the selected types of work.' },
    });
  }
}

async function assertLocation(db: Db, cityId: string, areaId: string | null | undefined) {
  const city = await db.city.findUnique({ where: { id: cityId }, select: { id: true, name: true, status: true } });
  if (!city || city.status === 'INACTIVE') throw badRequest('Choose a city in Pakistan where Poday Wala operates.', { fields: { cityId: 'Choose a valid city.' } });
  if (areaId) {
    const area = await db.area.findFirst({ where: { id: areaId, cityId, active: true }, select: { id: true } });
    if (!area) throw badRequest('Choose an area in the selected city.', { fields: { areaId: 'This area is not in the selected city.' } });
  }
  return city;
}

/** The customer's address formatted as text, with its location (must be in `cityId`). */
async function resolveAddress(db: Db, customerId: string, addressId: string, cityId: string) {
  const address = await db.address.findFirst({
    where: { id: addressId, userId: customerId },
    include: { area: { select: { name: true } }, city: { select: { name: true } } },
  });
  if (!address) throw badRequest('Choose one of your saved addresses.', { fields: { addressId: 'Address not found.' } });
  if (address.cityId !== cityId) throw badRequest('This address is in a different city.', { fields: { addressId: 'This address is in a different city.' } });
  const text = [address.line1, address.line2, address.area?.name, address.city.name].filter(Boolean).join(', ');
  return { addressText: text.slice(0, 500), lat: address.lat, lng: address.lng, areaId: address.areaId };
}

async function sitePhotos(db: Db, customerId: string, mediaIds: readonly string[]) {
  return assertMediaListOwnedBy(mediaIds, customerId, { kinds: ['PROJECT_PHOTO'], field: 'photoMediaIds', db });
}

// ---------------------------------------------------------------------------------------------------
// Create / draft
// ---------------------------------------------------------------------------------------------------

/** Input of {@link createDraftProject} (server-side drafts from other modules). */
export interface DraftProjectInput {
  customerId: string;
  title: string;
  description?: string | null;
  source: ProjectSource;
  cityId: string;
  areaId?: string | null;
  categoryIds?: readonly string[];
  serviceIds?: readonly string[];
  propertyType?: PropertyType;
  plotSize?: string | null;
  areaSqft?: number | null;
  dimensions?: Prisma.InputJsonValue | null;
  budgetMin?: number | null;
  budgetMax?: number | null;
  addressId?: string | null;
  addressText?: string | null;
  aiDesignId?: string | null;
  /** Media must be owned by the customer (PROJECT_PHOTO, AI_ORIGINAL or AI_GENERATED). */
  photos?: ReadonlyArray<{ mediaId: string; kind: ProjectPhotoKind; caption?: string | null }>;
  indicativeEstimate?: Prisma.InputJsonValue | null;
  materialsList?: Prisma.InputJsonValue | null;
}

/**
 * Creates a DRAFT project for a customer (used by the AI and estimator slices). Pass `db` to run it
 * inside your own transaction. Returns the id, ref and the wizard route to continue it.
 */
export async function createDraftProject(input: DraftProjectInput, db?: Tx): Promise<{ id: string; ref: string; route: string }> {
  const run = async (tx: Tx) => {
    const categoryIds = [...new Set(input.categoryIds ?? [])];
    if (categoryIds.length) await assertCategories(tx, categoryIds);
    if (input.serviceIds?.length) await assertServices(tx, input.serviceIds, categoryIds);
    await assertLocation(tx, input.cityId, input.areaId);
    const address = input.addressId ? await resolveAddress(tx, input.customerId, input.addressId, input.cityId) : null;
    const photos = input.photos ?? [];
    if (photos.length) {
      await assertMediaListOwnedBy(
        photos.map((p) => p.mediaId),
        input.customerId,
        { kinds: ['PROJECT_PHOTO', 'AI_ORIGINAL', 'AI_GENERATED'], field: 'photos', db: tx },
      );
    }
    const project = await withUniqueRef('PRJ', (ref) =>
      tx.project.create({
        data: {
          ref,
          customerId: input.customerId,
          title: input.title.trim().slice(0, 120) || 'My garden project',
          description: input.description ?? null,
          source: input.source,
          propertyType: input.propertyType ?? 'HOUSE',
          plotSize: input.plotSize ?? null,
          areaSqft: input.areaSqft ?? null,
          ...(input.dimensions != null ? { dimensions: input.dimensions } : {}),
          budgetMin: input.budgetMin ?? null,
          budgetMax: input.budgetMax ?? null,
          cityId: input.cityId,
          areaId: address?.areaId ?? input.areaId ?? null,
          addressId: input.addressId ?? null,
          addressText: address?.addressText ?? input.addressText ?? null,
          lat: address?.lat ?? null,
          lng: address?.lng ?? null,
          aiDesignId: input.aiDesignId ?? null,
          ...(input.indicativeEstimate != null ? { indicativeEstimate: input.indicativeEstimate } : {}),
          ...(input.materialsList != null ? { materialsList: input.materialsList } : {}),
          status: 'DRAFT',
          categories: { create: categoryIds.map((categoryId) => ({ categoryId })) },
          services: { create: [...new Set(input.serviceIds ?? [])].map((serviceId) => ({ serviceId })) },
          photos: { create: photos.map((p, index) => ({ mediaId: p.mediaId, kind: p.kind, caption: p.caption ?? null, sortOrder: index })) },
          statusEvents: { create: { fromStatus: null, toStatus: 'DRAFT', actorUserId: input.customerId, note: null } },
        },
        select: { id: true, ref: true },
      }),
    );
    return { id: project.id, ref: project.ref, route: `/request/new?projectId=${project.id}` };
  };
  return db ? run(db) : prisma.$transaction(run, TX_OPTIONS);
}

/** Result of submitting a project. */
export interface SubmitOutcome {
  projectId: string;
  ref: string;
  title: string;
  placeName: string;
  customerId: string;
}

/**
 * Customer-visible routing summary returned by create/submit. SINGLE-VENDOR compatibility shape (kept for
 * one release, docs/SINGLE_VENDOR_PLAN.md §3.2): always `{ invitedCount: 1, noMatches: false, requestedProfessionalNote: null }`.
 */
export interface MatchingSummaryDTO {
  invitedCount: number;
  noMatches: boolean;
  requestedProfessionalNote: string | null;
}

const HOUSE_ROUTING_SUMMARY: MatchingSummaryDTO = { invitedCount: 1, noMatches: false, requestedProfessionalNote: null };

function toMatchingSummary(outcome: SubmitOutcome | null): MatchingSummaryDTO | null {
  return outcome ? { ...HOUSE_ROUTING_SUMMARY } : null;
}

/** Validates completeness, moves DRAFT → SUBMITTED → AWAITING_QUOTATIONS and routes it to the house team (inside `tx`, project row locked). */
async function submitInTx(tx: Tx, projectId: string, actorUserId: string): Promise<SubmitOutcome> {
  const project = await tx.project.findUniqueOrThrow({
    where: { id: projectId },
    include: { categories: { select: { categoryId: true } }, city: { select: { name: true, status: true } }, area: { select: { name: true } } },
  });
  if (project.status !== 'DRAFT') throw conflict('This request has already been sent to our team.');
  const fields: Record<string, string> = {};
  if (project.categories.length === 0) fields.categoryIds = 'Choose at least one type of work.';
  if (!project.description || project.description.trim().length < 10) fields.description = 'Describe the work (at least 10 characters).';
  if (!project.addressText?.trim()) fields.addressText = 'Add the site address.';
  if (Object.keys(fields).length > 0) throw badRequest('Please complete your request before sending it.', { fields });
  if (project.city.status !== 'ACTIVE') {
    throw new AppError('CITY_NOT_AVAILABLE', `Poday Wala is not available in ${project.city.name} yet. We will let you know when we launch there.`, {
      statusCode: 400,
      details: { fields: { cityId: `Not available in ${project.city.name} yet.` } },
    });
  }

  const now = new Date();
  await requireProjectTransition(
    tx,
    { projectId, from: ['DRAFT'], to: 'SUBMITTED', actorUserId, data: { submittedAt: now, noMatches: false } },
    'This request has already been sent to our team.',
  );
  await inviteHouseTeam(tx, projectId, now);
  await requireProjectTransition(
    tx,
    { projectId, from: ['SUBMITTED'], to: 'AWAITING_QUOTATIONS', actorUserId: null, note: 'Sent to Poday Wala. Our team will prepare your quotation.' },
    'This request could not be sent. Please try again.',
  );
  return {
    projectId,
    ref: project.ref,
    title: project.title,
    placeName: [project.area?.name, project.city.name].filter(Boolean).join(', '),
    customerId: project.customerId,
  };
}

/** Notifications after a successful submit (call after commit): the customer and Poday Wala staff. */
export async function notifySubmitted(outcome: SubmitOutcome): Promise<void> {
  const hours = await getSetting('services.quoteTargetHours');
  await sendNotice(outcome.customerId, {
    type: 'SERVICE_REQUEST_RECEIVED',
    title: 'Request received',
    body: `We received "${outcome.title}". Our team will prepare your quotation, usually within ${hours} hours.`,
    route: `/project/${outcome.projectId}`,
    data: { projectId: outcome.projectId },
  });
  await notifyHouseStaff(
    {
      type: 'NEW_SERVICE_REQUEST',
      title: 'New service request',
      body: `${outcome.ref}: "${outcome.title}" in ${outcome.placeName}. Prepare the quotation.`,
      route: `/admin/requests/${outcome.projectId}`,
      data: { projectId: outcome.projectId },
    },
    { projectId: outcome.projectId },
  );
}

/** POST /projects - creates a draft (and optionally submits it). */
export async function createProject(
  customer: { id: string; phoneVerified: boolean },
  input: CreateProjectInput,
): Promise<{ project: ProjectDetailDTO; matching: MatchingSummaryDTO | null }> {
  if (input.submit && !customer.phoneVerified) throw phoneVerificationRequired();
  const categoryIds = [...new Set(input.categoryIds)];
  await assertCategories(prisma, categoryIds);
  await assertServices(prisma, input.serviceIds ?? [], categoryIds);
  await assertLocation(prisma, input.cityId, input.areaId);
  const address = input.addressId ? await resolveAddress(prisma, customer.id, input.addressId, input.cityId) : null;
  if (address?.areaId && input.areaId && address.areaId !== input.areaId) {
    throw badRequest('This address is in a different area.', { fields: { addressId: 'This address is in a different area.' } });
  }
  const photoIds = input.photoMediaIds ?? [];
  await sitePhotos(prisma, customer.id, photoIds);

  const source: ProjectSource = input.isCorporate ? 'CORPORATE' : 'MANUAL';
  const { projectId, outcome } = await prisma.$transaction(async (tx) => {
    const project = await withUniqueRef('PRJ', (ref) =>
      tx.project.create({
        data: {
          ref,
          customerId: customer.id,
          title: input.title,
          description: input.description ?? null,
          source,
          propertyType: input.propertyType,
          plotSize: input.plotSize ?? null,
          areaSqft: input.areaSqft ?? null,
          ...(input.dimensions ? { dimensions: input.dimensions } : {}),
          budgetMin: input.budgetMin ?? null,
          budgetMax: input.budgetMax ?? null,
          cityId: input.cityId,
          areaId: input.areaId ?? address?.areaId ?? null,
          addressId: input.addressId ?? null,
          addressText: input.addressText ?? address?.addressText ?? null,
          lat: input.lat ?? address?.lat ?? null,
          lng: input.lng ?? address?.lng ?? null,
          preferredStartDate: input.preferredStartDate ?? null,
          siteVisitRequested: input.siteVisitRequested,
          isCorporate: input.isCorporate,
          ...(input.isCorporate && input.corporateInfo ? { corporateInfo: input.corporateInfo } : {}),
          status: 'DRAFT',
          categories: { create: categoryIds.map((categoryId) => ({ categoryId })) },
          services: { create: [...new Set(input.serviceIds ?? [])].map((serviceId) => ({ serviceId })) },
          photos: { create: photoIds.map((mediaId, index) => ({ mediaId, kind: 'SITE' as const, sortOrder: index })) },
          statusEvents: { create: { fromStatus: null, toStatus: 'DRAFT', actorUserId: customer.id } },
        },
        select: { id: true },
      }),
    );
    if (!input.submit) return { projectId: project.id, outcome: null };
    await lockProjectRow(tx, project.id);
    return { projectId: project.id, outcome: await submitInTx(tx, project.id, customer.id) };
  }, TX_OPTIONS);

  if (outcome) await notifySubmitted(outcome);
  return { project: await getCustomerProject(customer.id, projectId), matching: toMatchingSummary(outcome) };
}

/** POST /projects/:id/submit. */
export async function submitProject(customerId: string, projectId: string): Promise<{ project: ProjectDetailDTO; matching: MatchingSummaryDTO }> {
  const outcome = await prisma.$transaction(async (tx) => {
    await lockProjectRow(tx, projectId);
    await requireCustomerProject(projectId, customerId, tx);
    return submitInTx(tx, projectId, customerId);
  }, TX_OPTIONS);
  await notifySubmitted(outcome);
  return { project: await getCustomerProject(customerId, projectId), matching: toMatchingSummary(outcome) as MatchingSummaryDTO };
}

// ---------------------------------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------------------------------

/** PATCH /projects/:id - drafts fully; submitted requests without quotations only outside their scope. */
export async function updateProject(customerId: string, projectId: string, input: UpdateProjectInput): Promise<ProjectDetailDTO> {
  await prisma.$transaction(async (tx) => {
    await lockProjectRow(tx, projectId);
    const project = await tx.project.findFirst({
      where: { id: projectId, customerId },
      include: {
        categories: { select: { categoryId: true } },
        photos: { select: { id: true, mediaId: true, kind: true } },
        _count: { select: { quotations: true } },
      },
    });
    if (!project) throw notFound('Project not found.');
    const isDraft = project.status === 'DRAFT';
    const openWithoutQuotes = (project.status === 'SUBMITTED' || project.status === 'AWAITING_QUOTATIONS') && project._count.quotations === 0;
    if (!isDraft && !openWithoutQuotes) {
      throw conflict(
        OPEN_FOR_QUOTES.includes(project.status)
          ? 'This request can no longer be edited because our team has already sent your quotation.'
          : 'This request can no longer be edited.',
      );
    }

    const currentCategoryIds = project.categories.map((c) => c.categoryId);
    const categoryIds = input.categoryIds ? [...new Set(input.categoryIds)] : currentCategoryIds;
    const cityId = input.cityId ?? project.cityId;
    const areaId = input.areaId === undefined ? project.areaId : input.areaId;

    if (!isDraft) {
      const sameCategories = categoryIds.length === currentCategoryIds.length && categoryIds.every((id) => currentCategoryIds.includes(id));
      const scopeChanged = !sameCategories || cityId !== project.cityId || areaId !== project.areaId;
      if (scopeChanged) {
        throw new AppError(
          'SCOPE_LOCKED',
          'The type of work and location cannot change after the request was sent to our team. Cancel it and create a new request instead.',
          { statusCode: 409 },
        );
      }
    }

    if (input.categoryIds) await assertCategories(tx, categoryIds);
    if (input.serviceIds) await assertServices(tx, input.serviceIds, categoryIds);
    if (input.cityId !== undefined || input.areaId !== undefined) await assertLocation(tx, cityId, areaId);
    if (input.categoryIds && !input.serviceIds) {
      // Drop services that no longer belong to the chosen categories.
      await tx.projectService.deleteMany({ where: { projectId, service: { categoryId: { notIn: categoryIds } } } });
    }

    const data: Prisma.ProjectUpdateInput = {};
    if (input.title !== undefined) data.title = input.title;
    if (input.description !== undefined) data.description = input.description;
    if (input.propertyType !== undefined) data.propertyType = input.propertyType;
    if (input.plotSize !== undefined) data.plotSize = input.plotSize;
    if (input.areaSqft !== undefined) data.areaSqft = input.areaSqft;
    if (input.dimensions !== undefined) data.dimensions = input.dimensions === null ? Prisma.DbNull : input.dimensions;
    if (input.budgetMin !== undefined) data.budgetMin = input.budgetMin;
    if (input.budgetMax !== undefined) data.budgetMax = input.budgetMax;
    const budgetMin = input.budgetMin === undefined ? project.budgetMin : input.budgetMin;
    const budgetMax = input.budgetMax === undefined ? project.budgetMax : input.budgetMax;
    if (budgetMin !== null && budgetMax !== null && budgetMin > budgetMax) {
      throw badRequest('The maximum budget must be at least the minimum.', { fields: { budgetMax: 'The maximum budget must be at least the minimum.' } });
    }
    if (input.cityId !== undefined) data.city = { connect: { id: cityId } };
    if (input.areaId !== undefined) data.area = areaId ? { connect: { id: areaId } } : { disconnect: true };
    if (input.addressId !== undefined) {
      if (input.addressId === null) {
        data.address = { disconnect: true };
      } else {
        const address = await resolveAddress(tx, customerId, input.addressId, cityId);
        if (address.areaId && areaId && address.areaId !== areaId) {
          throw badRequest('This address is in a different area.', { fields: { addressId: 'This address is in a different area.' } });
        }
        data.address = { connect: { id: input.addressId } };
        if (input.addressText === undefined) data.addressText = address.addressText;
        if (input.lat === undefined && address.lat !== null && address.lng !== null) {
          data.lat = address.lat;
          data.lng = address.lng;
        }
        if (areaId === null && address.areaId && isDraft) data.area = { connect: { id: address.areaId } };
      }
    }
    if (input.addressText !== undefined) data.addressText = input.addressText;
    if (input.lat !== undefined) data.lat = input.lat;
    if (input.lng !== undefined) data.lng = input.lng;
    if (input.preferredStartDate !== undefined) data.preferredStartDate = input.preferredStartDate;
    if (input.siteVisitRequested !== undefined) data.siteVisitRequested = input.siteVisitRequested;
    if (input.isCorporate !== undefined) data.isCorporate = input.isCorporate;
    if (input.corporateInfo !== undefined) data.corporateInfo = input.corporateInfo === null ? Prisma.DbNull : input.corporateInfo;
    if (isDraft && project.source === 'MANUAL' && input.isCorporate) data.source = 'CORPORATE';

    if (input.categoryIds) {
      await tx.projectCategory.deleteMany({ where: { projectId, categoryId: { notIn: categoryIds } } });
      await tx.projectCategory.createMany({ data: categoryIds.map((categoryId) => ({ projectId, categoryId })), skipDuplicates: true });
    }
    if (input.serviceIds) {
      const serviceIds = [...new Set(input.serviceIds)];
      await tx.projectService.deleteMany({ where: { projectId, serviceId: { notIn: serviceIds } } });
      await tx.projectService.createMany({ data: serviceIds.map((serviceId) => ({ projectId, serviceId })), skipDuplicates: true });
    }
    if (input.photoMediaIds) {
      const wanted = [...new Set(input.photoMediaIds)];
      const customerPhotos = project.photos.filter((p) => p.kind === 'SITE' || p.kind === 'REFERENCE');
      const attached = new Set(customerPhotos.map((p) => p.mediaId));
      const toAdd = wanted.filter((id) => !attached.has(id));
      await sitePhotos(tx, customerId, toAdd);
      await tx.projectPhoto.deleteMany({ where: { projectId, kind: { in: ['SITE', 'REFERENCE'] }, mediaId: { notIn: wanted } } });
      for (const [index, mediaId] of wanted.entries()) {
        if (attached.has(mediaId)) {
          await tx.projectPhoto.updateMany({ where: { projectId, mediaId, kind: { in: ['SITE', 'REFERENCE'] } }, data: { sortOrder: index } });
        } else {
          await tx.projectPhoto.create({ data: { projectId, mediaId, kind: 'SITE', sortOrder: index } });
        }
      }
    }
    await tx.project.update({ where: { id: projectId }, data });
    if (!isDraft) await recordProjectNote(tx, projectId, project.status, customerId, 'Request details updated');
  }, TX_OPTIONS);
  return getCustomerProject(customerId, projectId);
}

// ---------------------------------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------------------------------

/** GET /projects/:id (owner only). */
export async function getCustomerProject(customerId: string, projectId: string): Promise<ProjectDetailDTO> {
  const row = await prisma.project.findFirst({ where: { id: projectId, customerId }, include: projectDetailInclude });
  if (!row) throw notFound('Project not found.');
  return toProjectDetail(row, customerId, await loadCustomerProjectExtras(row));
}

/** GET /projects (mine). */
export async function listCustomerProjects(
  customerId: string,
  query: { page: number; pageSize: number; status?: ProjectStatus[]; group?: 'ACTIVE' | 'DRAFTS' | 'PAST' },
): Promise<Paginated<ProjectSummaryDTO>> {
  const statusFilters: Prisma.ProjectWhereInput[] = [];
  if (query.status?.length) statusFilters.push({ status: { in: query.status } });
  if (query.group === 'DRAFTS') statusFilters.push({ status: 'DRAFT' });
  if (query.group === 'PAST') statusFilters.push({ status: { in: [...CLOSED_PROJECT_STATUSES] } });
  if (query.group === 'ACTIVE') statusFilters.push({ status: { notIn: ['DRAFT', ...CLOSED_PROJECT_STATUSES] } });
  const where: Prisma.ProjectWhereInput = { customerId, ...(statusFilters.length ? { AND: statusFilters } : {}) };
  return paginate(
    query,
    (args) => prisma.project.findMany({ where, include: projectListInclude, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], ...args }),
    () => prisma.project.count({ where }),
    toProjectSummary,
  );
}

// ---------------------------------------------------------------------------------------------------
// Cancel
// ---------------------------------------------------------------------------------------------------

/** Payments for a booking that are still being processed (cancellation must wait for them). */
export async function bookingHasPaymentInFlight(db: Db, bookingId: string, milestoneIds: readonly string[]): Promise<boolean> {
  const count = await db.payment.count({
    where: {
      status: { in: ['PENDING', 'PROCESSING'] },
      OR: [{ purpose: 'BOOKING', referenceId: bookingId }, ...(milestoneIds.length ? [{ purpose: 'MILESTONE' as const, referenceId: { in: [...milestoneIds] } }] : [])],
      AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }],
    },
  });
  return count > 0;
}

export const PAYMENT_IN_PROGRESS_MESSAGE = 'A payment for this booking is being processed. Please wait a few minutes and try again.';

/**
 * POST /projects/:id/cancel - only before payment. Paid projects are cancelled from the booking (refund
 * request) or through support. Repeating the call on a cancelled project returns it unchanged.
 */
export async function cancelProject(customerId: string, projectId: string, reason: string): Promise<ProjectDetailDTO> {
  const outcome = await prisma.$transaction(async (tx) => {
    await lockProjectRow(tx, projectId);
    const project = await tx.project.findFirst({
      where: { id: projectId, customerId },
      include: {
        booking: { select: { id: true, status: true, milestones: { select: { id: true } } } },
      },
    });
    if (!project) throw notFound('Project not found.');
    if (project.status === 'CANCELLED') return null;
    if (!PRE_PAYMENT_PROJECT_STATUSES.includes(project.status)) {
      throw new AppError(
        'PROJECT_ALREADY_PAID',
        project.booking && (project.booking.status === 'CONFIRMED' || project.booking.status === 'SCHEDULED')
          ? 'This project has been paid. Cancel the booking to request a refund, or contact support.'
          : 'This project can no longer be cancelled here. Please contact support.',
        { statusCode: 409, details: { bookingId: project.booking?.id ?? null, supportRoute: `/support/new?projectId=${projectId}` } },
      );
    }
    const now = new Date();
    if (project.booking) {
      if (await bookingHasPaymentInFlight(tx, project.booking.id, project.booking.milestones.map((m) => m.id))) {
        throw new AppError('PAYMENT_IN_PROGRESS', PAYMENT_IN_PROGRESS_MESSAGE, { statusCode: 409 });
      }
      await transitionBooking(tx, {
        bookingId: project.booking.id,
        from: ['AWAITING_PAYMENT'],
        to: 'CANCELLED',
        data: { cancelledAt: now, cancellationReason: reason },
      });
    }
    await tx.quotation.updateMany({
      where: { projectId, status: { in: [...ACTIVE_QUOTATION_STATUSES] } },
      data: { status: 'REJECTED', rejectedAt: now, rejectionReason: 'The customer cancelled this request.' },
    });
    await tx.projectInvite.updateMany({ where: { projectId, status: { in: [...OPEN_INVITE_STATUSES] } }, data: { status: 'EXPIRED', respondedAt: now } });
    await requireProjectTransition(
      tx,
      { projectId, from: PRE_PAYMENT_PROJECT_STATUSES, to: 'CANCELLED', actorUserId: customerId, note: reason, data: { cancelledReason: reason, cancelledAt: now } },
      'This request can no longer be cancelled.',
    );
    return { title: project.title, ref: project.ref, wasDraft: project.status === 'DRAFT' };
  });
  if (outcome && !outcome.wasDraft) {
    await notifyHouseStaff(
      {
        type: 'PROJECT_CANCELLED',
        title: 'Request cancelled',
        body: `The customer cancelled ${outcome.ref} "${outcome.title}". No further action is needed.`,
        route: `/admin/requests/${projectId}`,
        data: { projectId },
      },
      { projectId },
    );
  }
  return getCustomerProject(customerId, projectId);
}

// ---------------------------------------------------------------------------------------------------
// Staff request handling (admin: /admin/projects/:id/assign | site-visit | decline)
// ---------------------------------------------------------------------------------------------------

/** Audit callback the admin layer passes in (runs inside the service transaction). */
export type AuditHook = (tx: Tx, entry: { action: string; entityType: string; entityId: string; before?: unknown; after?: unknown }) => Promise<void>;

/** Statuses in which staff can still plan / handle a request (not finished, not cancelled). */
const HANDLEABLE: readonly ProjectStatus[] = ['SUBMITTED', 'AWAITING_QUOTATIONS', 'QUOTATIONS_RECEIVED', 'PROFESSIONAL_SELECTED', 'AWAITING_PAYMENT', 'PAID', 'SCHEDULED', 'IN_PROGRESS', 'AWAITING_CUSTOMER_APPROVAL', 'DISPUTED'];

async function requireHouseProject(tx: Tx, projectId: string) {
  await lockProjectRow(tx, projectId);
  const project = await tx.project.findUnique({ where: { id: projectId } });
  if (!project || project.status === 'DRAFT') throw notFound('Request not found.');
  return project;
}

/** POST /admin/projects/:id/assign { staffUserId | null } - the staff member responsible for the request. */
export async function assignProjectStaff(actorUserId: string, projectId: string, staffUserId: string | null, onAudit?: AuditHook): Promise<{ changed: boolean }> {
  if (staffUserId) {
    const staff = await prisma.user.findUnique({ where: { id: staffUserId }, select: { status: true, roles: true, adminPermissions: true } });
    const ok = staff && staff.status === 'ACTIVE' && staff.roles.includes('ADMIN') && staff.adminPermissions.some((p) => p === 'PROJECTS' || p === 'SUPER_ADMIN');
    if (!ok) throw badRequest('Choose an active staff member who handles service requests.', { fields: { staffUserId: 'Must be an active staff member with the PROJECTS permission.' } });
  }
  const outcome = await prisma.$transaction(async (tx) => {
    const project = await requireHouseProject(tx, projectId);
    if (project.assignedStaffUserId === staffUserId) return null;
    await tx.project.update({ where: { id: projectId }, data: { assignedStaffUserId: staffUserId } });
    await onAudit?.(tx, { action: 'admin.project.assign', entityType: 'Project', entityId: projectId, before: { assignedStaffUserId: project.assignedStaffUserId }, after: { assignedStaffUserId: staffUserId } });
    return project;
  }, TX_OPTIONS);
  if (outcome && staffUserId && staffUserId !== actorUserId) {
    await sendNotice(staffUserId, {
      type: 'REQUEST_ASSIGNED',
      title: 'Request assigned to you',
      body: `${outcome.ref}: "${outcome.title}" is now yours to handle.`,
      route: `/admin/requests/${projectId}`,
      data: { projectId },
    });
  }
  return { changed: outcome !== null };
}

/** POST /admin/projects/:id/site-visit { at, note? } - schedules (or reschedules) the site visit. */
export async function scheduleSiteVisit(actorUserId: string, projectId: string, input: { at: Date; note?: string | undefined }, onAudit?: AuditHook): Promise<void> {
  if (input.at.getTime() < Date.now() - 24 * 3_600_000) {
    throw badRequest('The site visit cannot be in the past.', { fields: { at: 'Choose a time from today onwards.' } });
  }
  const outcome = await prisma.$transaction(async (tx) => {
    const project = await requireHouseProject(tx, projectId);
    if (!HANDLEABLE.includes(project.status)) throw new AppError('INVALID_TRANSITION', 'A site visit cannot be scheduled for a closed request.', { statusCode: 409 });
    await tx.project.update({ where: { id: projectId }, data: { siteVisitAt: input.at, siteVisitNote: input.note ?? null } });
    const when = input.at.toLocaleString('en-GB', { timeZone: 'Asia/Karachi', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
    await recordProjectNote(tx, projectId, project.status, actorUserId, `${project.siteVisitAt ? 'Site visit rescheduled' : 'Site visit scheduled'} for ${when}.`);
    await onAudit?.(tx, { action: 'admin.project.site_visit', entityType: 'Project', entityId: projectId, before: { siteVisitAt: project.siteVisitAt, siteVisitNote: project.siteVisitNote }, after: { siteVisitAt: input.at, siteVisitNote: input.note ?? null } });
    return { project, when };
  }, TX_OPTIONS);
  await sendNotice(outcome.project.customerId, {
    type: 'SITE_VISIT_SCHEDULED',
    title: 'Site visit scheduled',
    body: `Our team will visit the site for "${outcome.project.title}" on ${outcome.when}.${input.note ? ` ${input.note}` : ''}`,
    route: `/project/${projectId}`,
    data: { projectId },
  });
}

/** POST /admin/projects/:id/decline { reason } - Poday Wala cannot serve the request (before acceptance) → CANCELLED. */
export async function declineProject(actorUserId: string, projectId: string, reason: string, onAudit?: AuditHook): Promise<void> {
  const outcome = await prisma.$transaction(async (tx) => {
    const project = await requireHouseProject(tx, projectId);
    if (!['SUBMITTED', 'AWAITING_QUOTATIONS', 'QUOTATIONS_RECEIVED'].includes(project.status)) {
      throw new AppError('INVALID_TRANSITION', 'Only requests that have not been accepted yet can be declined. Cancel the job instead.', { statusCode: 409 });
    }
    const now = new Date();
    await tx.quotation.updateMany({ where: { projectId, status: { in: [...ACTIVE_QUOTATION_STATUSES] } }, data: { status: 'WITHDRAWN', withdrawnAt: now } });
    await tx.projectInvite.updateMany({ where: { projectId, status: { in: [...OPEN_INVITE_STATUSES, 'QUOTED'] } }, data: { status: 'DECLINED', respondedAt: now } });
    await requireProjectTransition(
      tx,
      { projectId, from: ['SUBMITTED', 'AWAITING_QUOTATIONS', 'QUOTATIONS_RECEIVED'], to: 'CANCELLED', actorUserId, note: `Poday Wala could not take on this request: ${reason}`, data: { cancelledReason: reason, cancelledAt: now } },
      'This request can no longer be declined.',
    );
    await onAudit?.(tx, { action: 'admin.project.decline', entityType: 'Project', entityId: projectId, before: { status: project.status }, after: { status: 'CANCELLED', reason } });
    return project;
  }, TX_OPTIONS);
  await sendNotice(outcome.customerId, {
    type: 'REQUEST_DECLINED',
    title: 'We cannot take on this request',
    body: `Sorry, Poday Wala cannot take on "${outcome.title}". Reason: ${reason}`,
    route: `/project/${projectId}`,
    data: { projectId },
  });
}
