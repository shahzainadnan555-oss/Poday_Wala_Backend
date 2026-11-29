/**
 * Reviews service - OWNER: CATALOG.
 *
 * Single-vendor (docs/SINGLE_VENDOR_PLAN.md §1.5, §3.4): reviews are of a Poday Wala PRODUCT or of Poday
 * Wala's SERVICE. `SERVICE` is a public alias of targetType PROFESSIONAL + the booking's team profile (the
 * house team); store (SUPPLIER) reviews are no longer created or listed.
 *
 * Rules (ARCHITECTURE.md §4 "Review"):
 *   - a review needs a COMPLETED booking owned by the author (target = Poday Wala's service) or a
 *     DELIVERED / COMPLETED order owned by the author (target = one of its products);
 *   - one review per (author, booking | order, target) - enforced under a transaction-scoped advisory
 *     lock, so concurrent submissions cannot create duplicates;
 *   - the target's ratingAvg / ratingCount are recomputed from visible reviews in the same transaction
 *     ({@link refreshTargetRating} - ADMIN moderation must call it after hiding / restoring a review);
 *   - staff with CATALOG (or SUPER_ADMIN) reply once, as "Poday Wala"; any signed-in user except the author may
 *     report a review (flags it for admin moderation, never hides it automatically).
 */
import { hasAdminPermission, type AuthUser } from '../../lib/auth/guards';
import { prisma, type Prisma, type ReviewReportReason, type ReviewTarget, type Tx } from '../../lib/db';
import { badRequest, conflict, forbidden, notFound } from '../../lib/errors';
import { paginated, pageArgs, type Paginated } from '../../lib/http';
import { getHouse } from '../../lib/house';
import { publicMediaUrl, type RatingSummaryDTO } from '../catalog/dto';
import { publicSupplierWhere } from '../catalog/purchasable';
import { assertMediaListOwnedBy } from '../media/service';
import { notify } from '../notifications/service';
import { BRAND_NAME, firstNameOf, reviewInclude, toReviewDTO, VISIBLE_REVIEW_STATUSES, type ReviewDTO } from './dto';
import type { CreateReviewInput, PublicReviewTarget, ReviewSort } from './schemas';

/** A reviewed entity. */
export interface ReviewTargetRef {
  type: ReviewTarget;
  id: string;
}

/** Advisory-lock class ids (two-int form; separate key space from the jobs' bigint locks). */
const REVIEW_DEDUPE_LOCK_CLASS = 72_001;
const REVIEW_RATING_LOCK_CLASS = 72_002;

/** Order statuses that allow reviewing (goods received). */
const REVIEWABLE_ORDER_STATUSES = ['DELIVERED', 'COMPLETED'] as const;

const visibleStatusFilter = { in: [...VISIBLE_REVIEW_STATUSES] } satisfies Prisma.EnumReviewStatusFilter;

/** Where-clause for the reviews of one target. */
export function reviewTargetWhere(target: ReviewTargetRef): Prisma.ReviewWhereInput {
  switch (target.type) {
    case 'PROFESSIONAL':
      return { targetType: 'PROFESSIONAL', professionalId: target.id };
    case 'SUPPLIER':
      return { targetType: 'SUPPLIER', supplierId: target.id };
    case 'PRODUCT':
      return { targetType: 'PRODUCT', productId: target.id };
  }
}

async function lockKey(tx: Tx, classId: number, key: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 AS ok FROM pg_advisory_xact_lock(${classId}::int, hashtext(${key}))`;
}

// -----------------------------------------------------------------------------------------------------
// Aggregates
// -----------------------------------------------------------------------------------------------------

/**
 * Recomputes ratingAvg (2 decimals) / ratingCount of a target from its visible reviews and stores them.
 * Must run inside the transaction that changed the reviews; serialised per target with an advisory lock
 * so concurrent changes never lose an update.
 */
export async function refreshTargetRating(tx: Tx, target: ReviewTargetRef): Promise<{ ratingAvg: number; ratingCount: number }> {
  await lockKey(tx, REVIEW_RATING_LOCK_CLASS, `${target.type}:${target.id}`);
  const aggregate = await tx.review.aggregate({
    where: { ...reviewTargetWhere(target), status: visibleStatusFilter },
    _avg: { rating: true },
    _count: { _all: true },
  });
  const ratingCount = aggregate._count._all;
  const ratingAvg = ratingCount > 0 ? Math.round((aggregate._avg.rating ?? 0) * 100) / 100 : 0;
  const data = { ratingAvg, ratingCount };
  switch (target.type) {
    case 'PROFESSIONAL':
      await tx.professionalProfile.update({ where: { id: target.id }, data });
      break;
    case 'SUPPLIER':
      await tx.supplierProfile.update({ where: { id: target.id }, data });
      break;
    case 'PRODUCT':
      await tx.product.update({ where: { id: target.id }, data });
      break;
  }
  return data;
}

/** Average, count and per-star distribution of a target's visible reviews. */
export async function ratingSummary(target: ReviewTargetRef): Promise<RatingSummaryDTO> {
  return summaryOf(reviewTargetWhere(target));
}

/** Rating summary of the visible reviews matching `scope`. */
async function summaryOf(scope: Prisma.ReviewWhereInput): Promise<RatingSummaryDTO> {
  const rows = await prisma.review.groupBy({
    by: ['rating'],
    where: { ...scope, status: visibleStatusFilter },
    _count: { _all: true },
  });
  const distribution: RatingSummaryDTO['distribution'] = { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 };
  let count = 0;
  let sum = 0;
  for (const row of rows) {
    const key = String(row.rating);
    if (key === '1' || key === '2' || key === '3' || key === '4' || key === '5') {
      distribution[key] = row._count._all;
      count += row._count._all;
      sum += row.rating * row._count._all;
    }
  }
  return { ratingAvg: count > 0 ? Math.round((sum / count) * 10) / 10 : 0, ratingCount: count, distribution };
}

/** Most recent visible reviews of a target. */
export async function recentReviews(target: ReviewTargetRef, take = 5): Promise<ReviewDTO[]> {
  const rows = await prisma.review.findMany({
    where: { ...reviewTargetWhere(target), status: visibleStatusFilter },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take,
    include: reviewInclude,
  });
  return rows.map(toReviewDTO);
}

// -----------------------------------------------------------------------------------------------------
// Public reads
// -----------------------------------------------------------------------------------------------------

/** 404 unless the target exists and is publicly visible. */
async function assertPublicTarget(target: ReviewTargetRef): Promise<void> {
  let exists = false;
  switch (target.type) {
    case 'PROFESSIONAL':
      exists = target.id === (await getHouse()).teamProfileId;
      break;
    case 'SUPPLIER':
      exists = false;
      break;
    case 'PRODUCT':
      exists =
        (await prisma.product.count({
          where: { id: target.id, status: { in: ['ACTIVE', 'INACTIVE', 'ARCHIVED'] }, supplier: publicSupplierWhere },
        })) > 0;
      break;
  }
  if (!exists) throw notFound('We could not find reviews for this listing.');
}

export interface ListReviewsParams {
  targetType: PublicReviewTarget;
  /** Product id (PRODUCT); ignored for SERVICE. */
  targetId?: string;
  /** SERVICE: only reviews of jobs that included this service. */
  serviceId?: string;
  rating?: number;
  withPhotos?: boolean;
  sort: ReviewSort;
  page: number;
  pageSize: number;
}

/** Visible reviews of a public target + its rating summary. */
export async function listReviews(params: ListReviewsParams): Promise<Paginated<ReviewDTO> & { summary: RatingSummaryDTO }> {
  const target: ReviewTargetRef =
    params.targetType === 'SERVICE' ? { type: 'PROFESSIONAL', id: (await getHouse()).teamProfileId } : { type: 'PRODUCT', id: params.targetId ?? '' };
  await assertPublicTarget(target);
  const scope: Prisma.ReviewWhereInput = {
    ...reviewTargetWhere(target),
    ...(params.targetType === 'SERVICE' && params.serviceId ? { booking: { project: { services: { some: { serviceId: params.serviceId } } } } } : {}),
  };
  const where: Prisma.ReviewWhereInput = {
    ...scope,
    status: visibleStatusFilter,
    ...(params.rating ? { rating: params.rating } : {}),
    ...(params.withPhotos ? { photos: { some: {} } } : {}),
  };
  const orderBy: Prisma.ReviewOrderByWithRelationInput[] =
    params.sort === 'rating_high'
      ? [{ rating: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }]
      : params.sort === 'rating_low'
        ? [{ rating: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }]
        : [{ createdAt: 'desc' }, { id: 'desc' }];
  const [rows, total, summary] = await Promise.all([
    prisma.review.findMany({ where, orderBy, ...pageArgs(params), include: reviewInclude }),
    prisma.review.count({ where }),
    summaryOf(scope),
  ]);
  return { ...paginated(rows.map(toReviewDTO), total, params), summary };
}

/** One visible review (a product review or a review of Poday Wala's service). */
export async function getReview(id: string): Promise<ReviewDTO> {
  const house = await getHouse();
  const review = await prisma.review.findFirst({
    where: { id, status: visibleStatusFilter, OR: [{ targetType: 'PRODUCT' }, { targetType: 'PROFESSIONAL', professionalId: house.teamProfileId }] },
    include: reviewInclude,
  });
  if (!review) throw notFound('We could not find this review.');
  return toReviewDTO(review);
}

// -----------------------------------------------------------------------------------------------------
// Eligibility
// -----------------------------------------------------------------------------------------------------

export interface ReviewEligibilityTargetDTO {
  /** SERVICE (a booking: Poday Wala's service) or PRODUCT (an order item). Send it as POST /reviews targetType. */
  targetType: 'PRODUCT' | 'SERVICE';
  /** Product id, or the internal team profile id for SERVICE. */
  targetId: string;
  /** Same as targetId for PRODUCT targets (convenience for POST /reviews), else null. */
  productId: string | null;
  name: string;
  imageUrl: string | null;
  reviewed: boolean;
  reviewId: string | null;
}

export interface ReviewEligibilityDTO {
  source:
    | { type: 'BOOKING'; id: string; ref: string; status: string }
    | { type: 'ORDER'; id: string; ref: string; status: string };
  /** True when at least one target can still be reviewed now. */
  canReview: boolean;
  /** Why nothing can be reviewed right now, else null. */
  reason: 'NOT_COMPLETED' | 'NOT_DELIVERED' | 'ALREADY_REVIEWED' | null;
  /** User-facing explanation for `reason`. */
  message: string | null;
  targets: ReviewEligibilityTargetDTO[];
}

/** What the signed-in user may review for one of their bookings or orders (403 for someone else's). */
export async function getReviewEligibility(userId: string, source: { bookingId?: string; orderId?: string }): Promise<ReviewEligibilityDTO> {
  if (source.bookingId) {
    const booking = await prisma.booking.findUnique({
      where: { id: source.bookingId },
      select: {
        id: true,
        ref: true,
        status: true,
        customerId: true,
        professional: { select: { id: true, avatarMedia: { select: { storageKey: true, visibility: true } } } },
      },
    });
    if (!booking) throw notFound('We could not find this booking.');
    if (booking.customerId !== userId) throw forbidden('You can only review your own bookings.');
    const existing = await prisma.review.findFirst({
      where: { authorUserId: userId, bookingId: booking.id, targetType: 'PROFESSIONAL' },
      select: { id: true },
    });
    const completed = booking.status === 'COMPLETED';
    const targets: ReviewEligibilityTargetDTO[] = [
      {
        targetType: 'SERVICE',
        targetId: booking.professional.id,
        productId: null,
        name: BRAND_NAME,
        imageUrl: publicMediaUrl(booking.professional.avatarMedia),
        reviewed: existing !== null,
        reviewId: existing?.id ?? null,
      },
    ];
    const canReview = completed && targets.some((target) => !target.reviewed);
    const reason = !completed ? 'NOT_COMPLETED' : canReview ? null : 'ALREADY_REVIEWED';
    return {
      source: { type: 'BOOKING', id: booking.id, ref: booking.ref, status: booking.status },
      canReview,
      reason,
      message:
        reason === 'NOT_COMPLETED'
          ? "You can review Poday Wala's service once the job is completed."
          : reason === 'ALREADY_REVIEWED'
            ? 'You have already reviewed this booking. Thank you!'
            : null,
      targets,
    };
  }

  const order = await prisma.order.findUnique({
    where: { id: source.orderId ?? '' },
    select: {
      id: true,
      ref: true,
      status: true,
      customerId: true,
      items: {
        orderBy: { createdAt: 'asc' },
        select: {
          productId: true,
          productName: true,
          product: {
            select: {
              name: true,
              images: {
                where: { media: { visibility: 'PUBLIC' } },
                orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
                take: 1,
                select: { media: { select: { storageKey: true, visibility: true } } },
              },
            },
          },
        },
      },
    },
  });
  if (!order) throw notFound('We could not find this order.');
  if (order.customerId !== userId) throw forbidden('You can only review your own orders.');
  const existing = await prisma.review.findMany({
    where: { authorUserId: userId, orderId: order.id },
    select: { id: true, targetType: true, productId: true },
  });
  const reviewIdFor = (targetType: ReviewTarget, productId: string | null): string | null =>
    existing.find((review) => review.targetType === targetType && (review.productId ?? null) === productId)?.id ?? null;

  // Single-vendor: an order is reviewed product by product (no store review).
  const targets: ReviewEligibilityTargetDTO[] = [];
  const seen = new Set<string>();
  for (const item of order.items) {
    if (seen.has(item.productId)) continue;
    seen.add(item.productId);
    const reviewId = reviewIdFor('PRODUCT', item.productId);
    targets.push({
      targetType: 'PRODUCT',
      targetId: item.productId,
      productId: item.productId,
      name: item.product.name || item.productName,
      imageUrl: publicMediaUrl(item.product.images[0]?.media),
      reviewed: reviewId !== null,
      reviewId,
    });
  }
  const delivered = (REVIEWABLE_ORDER_STATUSES as readonly string[]).includes(order.status);
  const canReview = delivered && targets.some((target) => !target.reviewed);
  const reason = !delivered ? 'NOT_DELIVERED' : canReview ? null : 'ALREADY_REVIEWED';
  return {
    source: { type: 'ORDER', id: order.id, ref: order.ref, status: order.status },
    canReview,
    reason,
    message:
      reason === 'NOT_DELIVERED'
        ? 'You can review this order once it has been delivered.'
        : reason === 'ALREADY_REVIEWED'
          ? 'You have already reviewed everything in this order. Thank you!'
          : null,
    targets,
  };
}

// -----------------------------------------------------------------------------------------------------
// Create / respond / report
// -----------------------------------------------------------------------------------------------------

interface ResolvedReviewContext {
  target: ReviewTargetRef;
  /** User to notify: the internal house account (fanned out to CATALOG staff, see notifications/house-fanout.ts). */
  ownerUserId: string;
  targetName: string;
  lockKey: string;
  dedupeWhere: Prisma.ReviewWhereInput;
  data: Pick<Prisma.ReviewUncheckedCreateInput, 'targetType' | 'professionalId' | 'supplierId' | 'productId' | 'bookingId' | 'orderId'>;
}

async function resolveReviewContext(userId: string, input: CreateReviewInput): Promise<ResolvedReviewContext> {
  if (input.bookingId) {
    const booking = await prisma.booking.findUnique({
      where: { id: input.bookingId },
      select: { id: true, status: true, customerId: true, professional: { select: { id: true, userId: true } } },
    });
    if (!booking) throw notFound('We could not find this booking.');
    if (booking.customerId !== userId) throw forbidden('You can only review your own bookings.');
    if (booking.status !== 'COMPLETED') {
      throw forbidden("You can review Poday Wala's service once the job is completed.", { reason: 'NOT_COMPLETED' });
    }
    return {
      target: { type: 'PROFESSIONAL', id: booking.professional.id },
      ownerUserId: booking.professional.userId,
      targetName: BRAND_NAME,
      lockKey: `B:${booking.id}:PROFESSIONAL`,
      dedupeWhere: { authorUserId: userId, bookingId: booking.id, targetType: 'PROFESSIONAL' },
      data: { targetType: 'PROFESSIONAL', professionalId: booking.professional.id, bookingId: booking.id },
    };
  }

  const order = await prisma.order.findUnique({
    where: { id: input.orderId ?? '' },
    select: {
      id: true,
      status: true,
      customerId: true,
      supplier: { select: { id: true, userId: true, businessName: true } },
      items: { select: { productId: true, productName: true } },
    },
  });
  if (!order) throw notFound('We could not find this order.');
  if (order.customerId !== userId) throw forbidden('You can only review your own orders.');
  if (!(REVIEWABLE_ORDER_STATUSES as readonly string[]).includes(order.status)) {
    throw forbidden('You can review this order once it has been delivered.', { reason: 'NOT_DELIVERED' });
  }
  const item = order.items.find((row) => row.productId === input.productId);
  if (!item || !input.productId) {
    throw badRequest('This product is not part of the order.', { fields: { productId: 'This product is not part of the order.' } });
  }
  return {
    target: { type: 'PRODUCT', id: item.productId },
    ownerUserId: order.supplier.userId,
    targetName: item.productName,
    lockKey: `O:${order.id}:PRODUCT:${item.productId}`,
    dedupeWhere: { authorUserId: userId, orderId: order.id, targetType: 'PRODUCT', productId: item.productId },
    data: { targetType: 'PRODUCT', productId: item.productId, orderId: order.id },
  };
}

/** Customer-app route of a target's reviews (service reviews use the SERVICE alias). */
function reviewsRoute(target: ReviewTargetRef): string {
  return target.type === 'PRODUCT' ? `/reviews?targetType=PRODUCT&targetId=${target.id}` : '/reviews?targetType=SERVICE';
}

function notificationCategory(target: ReviewTargetRef): 'PROJECTS' | 'ORDERS' {
  return target.type === 'PROFESSIONAL' ? 'PROJECTS' : 'ORDERS';
}

/** Creates a review (201). See the module header for the rules. */
export async function createReview(userId: string, input: CreateReviewInput): Promise<ReviewDTO> {
  const context = await resolveReviewContext(userId, input);

  const photos = await assertMediaListOwnedBy(input.photoMediaIds, userId, { kinds: ['REVIEW_PHOTO'], field: 'photoMediaIds' });
  if (photos.length > 0 && (await prisma.reviewPhoto.count({ where: { mediaId: { in: photos.map((photo) => photo.id) } } })) > 0) {
    throw badRequest('One of these photos is already used in another review.', { fields: { photoMediaIds: 'Photo already used.' } });
  }

  const reviewId = await prisma.$transaction(async (tx) => {
    await lockKey(tx, REVIEW_DEDUPE_LOCK_CLASS, context.lockKey);
    const existing = await tx.review.findFirst({ where: context.dedupeWhere, select: { id: true } });
    if (existing) throw conflict('You have already reviewed this.', { reviewId: existing.id });
    const review = await tx.review.create({
      data: {
        ...context.data,
        authorUserId: userId,
        rating: input.rating,
        title: input.title ?? null,
        body: input.body,
        status: 'PUBLISHED',
        photos: { create: photos.map((photo, index) => ({ mediaId: photo.id, sortOrder: index })) },
      },
      select: { id: true },
    });
    await refreshTargetRating(tx, context.target);
    return review.id;
  });

  const review = await prisma.review.findUniqueOrThrow({ where: { id: reviewId }, include: reviewInclude });
  const author = firstNameOf(review.author.name);
  await notify({
    userId: context.ownerUserId,
    type: 'REVIEW_RECEIVED',
    title: 'New review',
    body:
      context.target.type === 'PRODUCT'
        ? `${author} rated ${context.targetName} ${input.rating} out of 5.`
        : `${author} rated Poday Wala's service ${input.rating} out of 5.`,
    data: { route: reviewsRoute(context.target), reviewId, targetType: context.target.type, targetId: context.target.id },
    category: notificationCategory(context.target),
  });
  return toReviewDTO(review);
}

/**
 * Staff (CATALOG or SUPER_ADMIN) reply publicly as "Poday Wala" (once) to a review of a Poday Wala product
 * or of Poday Wala's service. Everyone else gets 403.
 */
export async function respondToReview(user: Pick<AuthUser, 'id' | 'roles' | 'adminPermissions'>, reviewId: string, body: string): Promise<ReviewDTO> {
  const review = await prisma.review.findUnique({
    where: { id: reviewId },
    select: {
      id: true,
      status: true,
      authorUserId: true,
      targetType: true,
      professionalId: true,
      supplierId: true,
      productId: true,
      responseBody: true,
      product: { select: { supplierId: true } },
    },
  });
  if (!review || !VISIBLE_REVIEW_STATUSES.includes(review.status)) throw notFound('We could not find this review.');
  if (!hasAdminPermission(user, 'CATALOG')) throw forbidden('Only Poday Wala staff can reply to reviews.');
  const house = await getHouse();
  const isHouseTarget =
    (review.targetType === 'PRODUCT' && review.product?.supplierId === house.storeId) ||
    (review.targetType === 'PROFESSIONAL' && review.professionalId === house.teamProfileId);
  if (!isHouseTarget) throw forbidden('This review is not about Poday Wala and cannot be replied to.');
  if (review.responseBody) throw conflict('You have already replied to this review.');

  const updated = await prisma.review.updateMany({
    where: { id: review.id, responseBody: null, status: visibleStatusFilter },
    data: { responseBody: body, respondedAt: new Date() },
  });
  if (updated.count === 0) throw conflict('You have already replied to this review.');

  const target: ReviewTargetRef = {
    type: review.targetType,
    id: review.professionalId ?? review.supplierId ?? review.productId ?? '',
  };
  await notify({
    userId: review.authorUserId,
    type: 'REVIEW_RESPONSE',
    title: 'Reply to your review',
    body: `${BRAND_NAME} replied to your review.`,
    data: { route: reviewsRoute(target), reviewId: review.id, targetType: target.type, targetId: target.id },
    category: notificationCategory(target),
  });
  return getReview(review.id);
}

/** Reports a review for admin moderation (idempotent per user). */
export async function reportReview(
  userId: string,
  reviewId: string,
  input: { reason: ReviewReportReason; details?: string },
): Promise<{ reviewId: string; reported: true; alreadyReported: boolean }> {
  const review = await prisma.review.findUnique({ where: { id: reviewId }, select: { id: true, status: true, authorUserId: true } });
  if (!review || !VISIBLE_REVIEW_STATUSES.includes(review.status)) throw notFound('We could not find this review.');
  if (review.authorUserId === userId) throw forbidden("You can't report your own review.");

  const alreadyReported = await prisma.$transaction(async (tx) => {
    const created = await tx.reviewReport.createMany({
      data: [{ reviewId: review.id, reporterUserId: userId, reason: input.reason, details: input.details ?? null }],
      skipDuplicates: true,
    });
    if (created.count === 0) return true;
    await tx.review.update({ where: { id: review.id }, data: { reportCount: { increment: 1 }, lastReportedAt: new Date() } });
    // Flag for moderation; FLAGGED reviews stay visible until an admin hides them.
    await tx.review.updateMany({ where: { id: review.id, status: 'PUBLISHED' }, data: { status: 'FLAGGED' } });
    return false;
  });
  return { reviewId: review.id, reported: true, alreadyReported };
}
