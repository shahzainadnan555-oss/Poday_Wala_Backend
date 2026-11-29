/**
 * Review request schemas - OWNER: CATALOG.
 */
import { z } from 'zod';

import { ReviewReportReason } from '../../lib/db';
import { pageQuerySchema, zId, zOptionalText } from '../../lib/http';
import { optionalQuery, zOptionalQueryBoolean } from '../catalog/query-helpers';

export const REVIEW_SORTS = ['recent', 'rating_high', 'rating_low'] as const;
export type ReviewSort = (typeof REVIEW_SORTS)[number];

/** Max photos per review. */
export const MAX_REVIEW_PHOTOS = 6;

/**
 * Public review targets (single-vendor): PRODUCT (a Poday Wala product) or SERVICE (Poday Wala's service -
 * internally targetType PROFESSIONAL + the house team). Store (SUPPLIER) reviews are no longer offered.
 */
export const PUBLIC_REVIEW_TARGETS = ['PRODUCT', 'SERVICE'] as const;
export type PublicReviewTarget = (typeof PUBLIC_REVIEW_TARGETS)[number];

export const listReviewsQuerySchema = pageQuerySchema
  .extend({
    targetType: z.enum(PUBLIC_REVIEW_TARGETS, {
      error: 'Choose PRODUCT or SERVICE.',
    }),
    /** Required for PRODUCT (the product id); ignored for SERVICE. */
    targetId: optionalQuery(zId.optional()),
    /** SERVICE only: just the reviews of jobs that included this service. */
    serviceId: optionalQuery(zId.optional()),
    /** Only reviews with exactly this star rating. */
    rating: optionalQuery(z.coerce.number().int().min(1).max(5).optional()),
    /** Only reviews with photos. */
    withPhotos: zOptionalQueryBoolean,
    sort: optionalQuery(z.enum(REVIEW_SORTS).default('recent')),
  })
  .refine((value) => value.targetType !== 'PRODUCT' || Boolean(value.targetId), { message: 'Choose the product.', path: ['targetId'] });

export const eligibilityQuerySchema = z
  .object({
    bookingId: optionalQuery(zId.optional()),
    orderId: optionalQuery(zId.optional()),
  })
  .refine((value) => Boolean(value.bookingId) !== Boolean(value.orderId), {
    message: 'Pass either bookingId or orderId.',
    path: ['bookingId'],
  });

export const createReviewSchema = z
  .object({
    bookingId: zId.optional(),
    orderId: zId.optional(),
    /** SERVICE for a booking (PROFESSIONAL is accepted as a legacy alias); PRODUCT for an order item. */
    targetType: z.enum(['PRODUCT', 'SERVICE', 'PROFESSIONAL'], {
      error: 'Choose PRODUCT or SERVICE.',
    }),
    /** Required when targetType is PRODUCT (a product of the order). */
    productId: zId.optional(),
    rating: z.number().int('Choose 1 to 5 stars.').min(1, 'Choose 1 to 5 stars.').max(5, 'Choose 1 to 5 stars.'),
    title: zOptionalText(120),
    body: z.string().trim().min(10, 'Please write at least 10 characters.').max(2000),
    photoMediaIds: z.array(zId).max(MAX_REVIEW_PHOTOS).default([]),
  })
  .superRefine((value, ctx) => {
    if (Boolean(value.bookingId) === Boolean(value.orderId)) {
      ctx.addIssue({
        code: 'custom',
        path: ['bookingId'],
        message: 'Review either a booking or an order.',
      });
      return;
    }
    if (value.bookingId && value.targetType === 'PRODUCT') {
      ctx.addIssue({
        code: 'custom',
        path: ['targetType'],
        message: "A booking is reviewed as Poday Wala's service.",
      });
    }
    if (value.orderId && value.targetType !== 'PRODUCT') {
      ctx.addIssue({
        code: 'custom',
        path: ['targetType'],
        message: 'An order is reviewed product by product.',
      });
    }
    if (value.targetType === 'PRODUCT' && !value.productId) {
      ctx.addIssue({
        code: 'custom',
        path: ['productId'],
        message: 'Choose the product you are reviewing.',
      });
    }
    if (value.targetType !== 'PRODUCT' && value.productId) {
      ctx.addIssue({
        code: 'custom',
        path: ['productId'],
        message: 'A product can only be given for a product review.',
      });
    }
  });
export type CreateReviewInput = z.output<typeof createReviewSchema>;

export const respondSchema = z.object({
  body: z.string().trim().min(2, 'Please write a reply.').max(1000),
});

export const reportSchema = z.object({
  reason: z.enum(ReviewReportReason),
  details: zOptionalText(500),
});
