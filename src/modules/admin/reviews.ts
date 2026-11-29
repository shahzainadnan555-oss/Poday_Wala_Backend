/**
 * Admin - reviews moderation (permission CATALOG). OWNER: WS2. Contract: docs/api/admin.md §15, plan §1.5.
 *
 *   GET  /reviews?status=PUBLISHED|HIDDEN|FLAGGED&reported=true|false&targetType=PRODUCT|SERVICE&q&page&pageSize
 *   POST /reviews/:id/hide     { reason }   → HIDDEN, open reports resolved, target rating refreshed
 *   POST /reviews/:id/publish  {}           → PUBLISHED, open reports resolved, target rating refreshed
 *   POST /reviews/:id/respond  { body }     → public reply shown as "Poday Wala" (the staff user is in the audit log)
 *
 * Only product reviews and Poday Wala service reviews (targetType PROFESSIONAL with professionalId = the house
 * team) are listed; they are presented through the public review DTO (target SERVICE = "Poday Wala").
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import { AppError, notFound } from '../../lib/errors';
import { prisma, ReviewStatus, type Prisma, type Review, type Tx } from '../../lib/db';
import { getHouse } from '../../lib/house';
import { idParamsSchema, paginate, parseBody, parseParams, parseQuery, zQueryBoolean } from '../../lib/http';
import { reviewInclude, toReviewDTO, type ReviewDTO, type ReviewRow } from '../reviews/dto';
import { refreshTargetRating, type ReviewTargetRef } from '../reviews/service';
import { adminAudit, adminGuard, contains, iso, listQuery, orderBy, reasonBody } from './common';

const adminReviewInclude = {
  ...reviewInclude,
  reports: { where: { resolvedAt: null }, orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, reason: true, details: true, createdAt: true } },
  booking: { select: { ref: true, ...reviewInclude.booking.select } },
  order: { select: { ref: true, ...reviewInclude.order.select } },
} satisfies Prisma.ReviewInclude;
type AdminReviewRow = Prisma.ReviewGetPayload<{ include: typeof adminReviewInclude }>;

/** Admin review: the public review DTO plus moderation fields. */
export interface AdminReviewDTO extends ReviewDTO {
  status: ReviewStatus;
  authorUserId: string;
  bookingRef: string | null;
  orderRef: string | null;
  reportCount: number;
  lastReportedAt: string | null;
  /** Reports not yet handled by moderation (newest first, at most 20). */
  openReports: Array<{ id: string; reason: string; details: string | null; createdAt: string }>;
  updatedAt: string;
}

function toAdminReviewDTO(row: AdminReviewRow): AdminReviewDTO {
  return {
    ...toReviewDTO(row as unknown as ReviewRow),
    status: row.status,
    authorUserId: row.authorUserId,
    bookingRef: row.booking?.ref ?? null,
    orderRef: row.order?.ref ?? null,
    reportCount: row.reportCount,
    lastReportedAt: iso(row.lastReportedAt),
    openReports: row.reports.map((r) => ({ id: r.id, reason: r.reason, details: r.details, createdAt: r.createdAt.toISOString() })),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function targetOf(review: Pick<Review, 'targetType' | 'productId' | 'professionalId' | 'supplierId'>): ReviewTargetRef | null {
  if (review.targetType === 'PRODUCT' && review.productId) return { type: 'PRODUCT', id: review.productId };
  if (review.targetType === 'PROFESSIONAL' && review.professionalId) return { type: 'PROFESSIONAL', id: review.professionalId };
  if (review.targetType === 'SUPPLIER' && review.supplierId) return { type: 'SUPPLIER', id: review.supplierId };
  return null;
}

const listSchema = listQuery(['createdAt', 'rating', 'reportCount'] as const).extend({
  status: z.enum(ReviewStatus).optional(),
  reported: zQueryBoolean.optional(),
  targetType: z.enum(['PRODUCT', 'SERVICE']).optional(),
});

const respondBody = z.object({ body: z.string().trim().min(2, 'Write a short reply.').max(2000) });

export const adminReviewRoutes: FastifyPluginAsync = async (app) => {
  const CATALOG = adminGuard('CATALOG');

  app.get('/reviews', { preHandler: CATALOG }, async (req) => {
    const query = parseQuery(listSchema, req);
    const { teamProfileId } = await getHouse();
    const product: Prisma.ReviewWhereInput = { targetType: 'PRODUCT' };
    const service: Prisma.ReviewWhereInput = { targetType: 'PROFESSIONAL', professionalId: teamProfileId };
    const where: Prisma.ReviewWhereInput = {
      AND: [
        query.targetType === 'PRODUCT' ? product : query.targetType === 'SERVICE' ? service : { OR: [product, service] },
        ...(query.status ? [{ status: query.status }] : []),
        ...(query.reported === true ? [{ reports: { some: { resolvedAt: null } } }] : []),
        ...(query.reported === false ? [{ reports: { none: { resolvedAt: null } } }] : []),
        ...(query.q ? [{ OR: [{ body: contains(query.q) }, { title: contains(query.q) }, { product: { name: contains(query.q) } }] }] : []),
      ],
    };
    return paginate(
      query,
      (args) => prisma.review.findMany({ where, include: adminReviewInclude, orderBy: orderBy(query.sort, query.order), ...args }),
      () => prisma.review.count({ where }),
      toAdminReviewDTO,
    );
  });

  /** Moves a review to HIDDEN / PUBLISHED, resolves its open reports and refreshes the target's rating. */
  async function moderate(reviewId: string, to: 'HIDDEN' | 'PUBLISHED', audit: (tx: Tx, before: Review) => Promise<void>) {
    const updated = await prisma.$transaction(async (tx) => {
      const before = await tx.review.findUnique({ where: { id: reviewId } });
      if (!before) throw notFound('Review not found.');
      const openReports = await tx.reviewReport.count({ where: { reviewId, resolvedAt: null } });
      if (before.status === to && openReports === 0) {
        throw new AppError('INVALID_TRANSITION', to === 'HIDDEN' ? 'This review is already hidden.' : 'This review is already published.', { statusCode: 409 });
      }
      const moved = await tx.review.updateMany({ where: { id: reviewId, status: before.status }, data: { status: to } });
      if (moved.count !== 1) throw new AppError('INVALID_TRANSITION', 'This review was just changed. Refresh and try again.', { statusCode: 409 });
      await tx.reviewReport.updateMany({ where: { reviewId, resolvedAt: null }, data: { resolvedAt: new Date() } });
      const target = targetOf(before);
      if (target) await refreshTargetRating(tx, target);
      await audit(tx, before);
      return tx.review.findUniqueOrThrow({ where: { id: reviewId }, include: adminReviewInclude });
    });
    return toAdminReviewDTO(updated);
  }

  app.post('/reviews/:id/hide', { preHandler: CATALOG }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { reason } = parseBody(reasonBody, req);
    return moderate(id, 'HIDDEN', (tx, before) =>
      adminAudit(req, { action: 'admin.review.hide', entityType: 'Review', entityId: id, before: { status: before.status }, after: { status: 'HIDDEN', reason } }, tx),
    );
  });

  app.post('/reviews/:id/publish', { preHandler: CATALOG }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return moderate(id, 'PUBLISHED', (tx, before) =>
      adminAudit(req, { action: 'admin.review.publish', entityType: 'Review', entityId: id, before: { status: before.status }, after: { status: 'PUBLISHED' } }, tx),
    );
  });

  app.post('/reviews/:id/respond', { preHandler: CATALOG }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { body } = parseBody(respondBody, req);
    const updated = await prisma.$transaction(async (tx) => {
      const before = await tx.review.findUnique({ where: { id }, select: { responseBody: true, respondedAt: true } });
      if (!before) throw notFound('Review not found.');
      await tx.review.update({ where: { id }, data: { responseBody: body, respondedAt: new Date() } });
      await adminAudit(req, { action: 'admin.review.respond', entityType: 'Review', entityId: id, before, after: { responseBody: body, shownAs: 'Poday Wala' } }, tx);
      return tx.review.findUniqueOrThrow({ where: { id }, include: adminReviewInclude });
    });
    return toAdminReviewDTO(updated);
  });
};
