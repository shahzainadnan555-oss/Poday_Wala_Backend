/**
 * Support - zod request schemas. OWNER: PROJECTS.
 */
import { z } from 'zod';

import { ComplaintStatus, ComplaintType, ResolutionType } from '../../lib/db';
import { pageQuerySchema, zCsv, zId, zText } from '../../lib/http';

/** Complaint categories (Complaint.category) with user-facing labels. */
export const COMPLAINT_CATEGORIES = {
  QUALITY: 'Quality of work',
  DELAY: 'Delay or no-show',
  PAYMENT: 'Payment problem',
  REFUND: 'Refund request',
  CANCELLATION: 'Cancellation',
  BEHAVIOUR: 'Behaviour or conduct',
  OFF_PLATFORM_PAYMENT: 'Asked to pay outside the app',
  SAFETY: 'Safety concern',
  DELIVERY: 'Delivery problem',
  PRODUCT: 'Product problem',
  ACCOUNT: 'Account or app problem',
  OTHER: 'Other',
} as const;
export type ComplaintCategory = keyof typeof COMPLAINT_CATEGORIES;
const CATEGORY_KEYS = Object.keys(COMPLAINT_CATEGORIES) as [ComplaintCategory, ...ComplaintCategory[]];

export const createComplaintSchema = z
  .object({
    type: z.enum(ComplaintType).default('COMPLAINT'),
    category: z.enum(CATEGORY_KEYS),
    subject: zText(150).refine((value) => value.length >= 3, 'Use at least 3 characters.'),
    description: zText(4000).refine((value) => value.length >= 10, 'Describe the problem (at least 10 characters).'),
    projectId: zId.optional(),
    bookingId: zId.optional(),
    orderId: zId.optional(),
    paymentId: zId.optional(),
    attachmentMediaIds: z.array(zId).max(6).default([]),
  })
  .superRefine((value, ctx) => {
    const refs = [value.projectId, value.bookingId, value.orderId, value.paymentId].filter(Boolean);
    if (refs.length > 1) {
      ctx.addIssue({ code: 'custom', path: ['bookingId'], message: 'Choose only one booking, order, project or payment.' });
    }
    if (value.type === 'DISPUTE' && refs.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['bookingId'], message: 'A dispute must be about a booking, order, project or payment.' });
    }
  });
export type CreateComplaintInput = z.output<typeof createComplaintSchema>;

export const complaintListQuerySchema = pageQuerySchema.extend({
  status: zCsv.pipe(z.array(z.enum(ComplaintStatus)).max(10)).optional(),
});

export const complaintMessageSchema = z.object({
  body: zText(4000),
  attachmentMediaIds: z.array(zId).max(6).default([]),
});

// ---------------------------------------------------------------------------------------------------
// Admin (staff) bodies - /api/v1/admin/support/complaints*
// ---------------------------------------------------------------------------------------------------

/** GET /admin/support/complaints ?status&type&assigned=me|none|<userId>&q&page. */
export const adminComplaintListQuerySchema = pageQuerySchema.extend({
  status: zCsv.pipe(z.array(z.enum(ComplaintStatus)).max(10)).optional(),
  type: z.enum(ComplaintType).optional(),
  assigned: z.union([z.literal('me'), z.literal('none'), zId]).optional(),
  q: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((v) => (v ? v : undefined)),
});
export type AdminComplaintListQuery = z.output<typeof adminComplaintListQuerySchema>;

/** POST /admin/support/complaints/:id/status. */
export const complaintStatusSchema = z.object({
  status: z.enum(['IN_REVIEW', 'AWAITING_USER']),
  assignToSelf: z.boolean().optional(),
});

/** POST /admin/support/complaints/:id/reply. `awaitUser` moves the case to AWAITING_USER (public replies only). */
export const supportReplySchema = z.object({
  body: zText(4000),
  isInternal: z.boolean().default(false),
  attachmentMediaIds: z.array(zId).max(6).default([]),
  awaitUser: z.boolean().optional(),
});

/** POST /admin/support/complaints/:id/resolve - body of ResolveComplaintInput (service.ts). */
export const resolveComplaintSchema = z
  .object({
    outcome: z.enum(['RESOLVED', 'REJECTED']),
    resolutionType: z.enum(ResolutionType).optional(),
    resolution: zText(4000).refine((value) => value.length >= 3, 'Write a short resolution for the customer.'),
    refundId: zId.nullable().optional(),
    bookingOutcome: z.enum(['RESTORE', 'IN_PROGRESS', 'COMPLETED', 'REFUND_PENDING']).optional(),
  })
  .refine((value) => value.outcome !== 'RESOLVED' || value.resolutionType !== undefined, { message: 'Choose a resolution type.', path: ['resolutionType'] });
export type ResolveComplaintBody = z.output<typeof resolveComplaintSchema>;
