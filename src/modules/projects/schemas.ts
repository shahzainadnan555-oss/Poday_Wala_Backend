/**
 * Projects - zod request schemas (params, query, body). OWNER: PROJECTS.
 * Unknown keys are stripped (client-sent totals are ignored: totals are computed by the server).
 */
import { z } from 'zod';

import {
  BookingStatus,
  InviteStatus,
  LineItemType,
  PaymentPlan,
  ProjectStatus,
  PropertyType,
  QuotationStatus,
  RecurrenceInterval,
} from '../../lib/db';
import { pageQuerySchema, zCsv, zDateTime, zId, zOptionalText, zRupees, zText } from '../../lib/http';

// ---------------------------------------------------------------------------------------------------
// Shared building blocks
// ---------------------------------------------------------------------------------------------------

const PAKISTAN_MESSAGE = 'The location must be in Pakistan.';
/** Latitude inside Pakistan's bounding box. */
export const zLat = z.number().min(23.5, PAKISTAN_MESSAGE).max(37.2, PAKISTAN_MESSAGE);
/** Longitude inside Pakistan's bounding box. */
export const zLng = z.number().min(60.8, PAKISTAN_MESSAGE).max(77.9, PAKISTAN_MESSAGE);

/** "YYYY-MM-DD" (a Pakistan calendar day, start of day Asia/Karachi) or a full ISO-8601 date-time → Date. */
export const zDateInput = z.union([
  z.iso.date().transform((day) => new Date(`${day}T00:00:00+05:00`)),
  zDateTime,
]);

/** Optional text that may be cleared with null or "" (→ null). */
const zNullableText = (max: number) =>
  z
    .union([z.null(), z.string().trim().max(max)])
    .optional()
    .transform((value) => (value === '' ? null : value));

/** Comma-separated enum list in a query string, e.g. `?status=INVITED,VIEWED`. */
export function zEnumCsv<const T extends Record<string, string>>(values: T) {
  return zCsv.pipe(z.array(z.enum(values)).max(20));
}

export const projectIdParamsSchema = z.object({ projectId: zId });
export const jobMilestoneParamsSchema = z.object({ id: zId, milestoneId: zId });

export const dimensionsSchema = z.object({
  length: z.number().positive().max(100_000).optional(),
  width: z.number().positive().max(100_000).optional(),
  unit: z.enum(['FT', 'M']).default('FT'),
  notes: zOptionalText(300),
});

export const corporateInfoSchema = z.object({
  companyName: zText(120),
  contactPerson: zOptionalText(80),
  designation: zOptionalText(80),
  ntn: zOptionalText(20),
  notes: zOptionalText(1000),
});

// ---------------------------------------------------------------------------------------------------
// Projects (customer)
// ---------------------------------------------------------------------------------------------------

const titleSchema = zText(120).refine((value) => value.length >= 3, 'Use at least 3 characters.');

export const createProjectSchema = z
  .object({
    title: titleSchema,
    description: zOptionalText(4000),
    categoryIds: z.array(zId).min(1, 'Choose at least one type of work.').max(8),
    serviceIds: z.array(zId).max(20).optional(),
    propertyType: z.enum(PropertyType).default('HOUSE'),
    plotSize: zOptionalText(40),
    areaSqft: z.number().positive().max(10_000_000).optional(),
    dimensions: dimensionsSchema.optional(),
    budgetMin: zRupees.optional(),
    budgetMax: zRupees.optional(),
    cityId: zId,
    areaId: zId.optional(),
    addressId: zId.optional(),
    addressText: zOptionalText(500),
    lat: zLat.optional(),
    lng: zLng.optional(),
    preferredStartDate: zDateInput.optional(),
    siteVisitRequested: z.boolean().default(false),
    photoMediaIds: z.array(zId).max(12).optional(),
    isCorporate: z.boolean().default(false),
    corporateInfo: corporateInfoSchema.optional(),
    targetProfessionalId: zId.optional(),
    /** true = create and submit in one step (verified phone required). */
    submit: z.boolean().default(false),
  })
  .superRefine((value, ctx) => {
    if (value.budgetMin !== undefined && value.budgetMax !== undefined && value.budgetMin > value.budgetMax) {
      ctx.addIssue({ code: 'custom', path: ['budgetMax'], message: 'The maximum budget must be at least the minimum.' });
    }
    if ((value.lat === undefined) !== (value.lng === undefined)) {
      ctx.addIssue({ code: 'custom', path: ['lat'], message: 'Send both latitude and longitude.' });
    }
    if (value.isCorporate && !value.corporateInfo) {
      ctx.addIssue({ code: 'custom', path: ['corporateInfo', 'companyName'], message: 'Enter the company name.' });
    }
  });
export type CreateProjectInput = z.output<typeof createProjectSchema>;

export const updateProjectSchema = z
  .object({
    title: titleSchema.optional(),
    description: zNullableText(4000),
    categoryIds: z.array(zId).min(1, 'Choose at least one type of work.').max(8).optional(),
    serviceIds: z.array(zId).max(20).optional(),
    propertyType: z.enum(PropertyType).optional(),
    plotSize: zNullableText(40),
    areaSqft: z.number().positive().max(10_000_000).nullable().optional(),
    dimensions: dimensionsSchema.nullable().optional(),
    budgetMin: zRupees.nullable().optional(),
    budgetMax: zRupees.nullable().optional(),
    cityId: zId.optional(),
    areaId: zId.nullable().optional(),
    addressId: zId.nullable().optional(),
    addressText: zNullableText(500),
    lat: zLat.nullable().optional(),
    lng: zLng.nullable().optional(),
    preferredStartDate: zDateInput.nullable().optional(),
    siteVisitRequested: z.boolean().optional(),
    /** Full replacement list of the customer's site photos (AI photos are kept). */
    photoMediaIds: z.array(zId).max(12).optional(),
    isCorporate: z.boolean().optional(),
    corporateInfo: corporateInfoSchema.nullable().optional(),
    targetProfessionalId: zId.nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (typeof value.budgetMin === 'number' && typeof value.budgetMax === 'number' && value.budgetMin > value.budgetMax) {
      ctx.addIssue({ code: 'custom', path: ['budgetMax'], message: 'The maximum budget must be at least the minimum.' });
    }
    if ((value.lat === undefined) !== (value.lng === undefined) || (value.lat === null) !== (value.lng === null)) {
      ctx.addIssue({ code: 'custom', path: ['lat'], message: 'Send both latitude and longitude.' });
    }
  });
export type UpdateProjectInput = z.output<typeof updateProjectSchema>;

export const projectListQuerySchema = pageQuerySchema.extend({
  status: zEnumCsv(ProjectStatus).optional(),
  /** ACTIVE = not closed, DRAFTS, PAST = completed / cancelled / refunded. */
  group: z.enum(['ACTIVE', 'DRAFTS', 'PAST']).optional(),
});

export const reasonSchema = z.object({ reason: zText(1000) });
export const optionalReasonSchema = z.object({ reason: zOptionalText(1000) });
export const inviteProfessionalSchema = z.object({ professionalId: zId });

// ---------------------------------------------------------------------------------------------------
// Quotations
// ---------------------------------------------------------------------------------------------------

const quantitySchema = z
  .number()
  .positive('Quantity must be more than 0.')
  .max(1_000_000)
  .refine((value) => Math.abs(value * 1000 - Math.round(value * 1000)) < 1e-6, 'Use at most 3 decimal places.');

export const lineItemInputSchema = z.object({
  type: z.enum(LineItemType),
  description: zText(300),
  quantity: quantitySchema,
  unitLabel: zOptionalText(40),
  unitPrice: zRupees,
});

export const milestoneInputSchema = z.object({
  title: zText(120),
  description: zOptionalText(1000),
  amount: zRupees.min(1, 'Each milestone must be at least Rs 1.'),
  dueAfterDays: z.number().int().min(0).max(365).optional(),
});

export const quotationInputSchema = z
  .object({
    serviceDescription: zText(4000),
    lineItems: z.array(lineItemInputSchema).min(1, 'Add at least one line item.').max(50),
    otherChargesNote: zOptionalText(300),
    discount: zRupees.default(0),
    estimatedDays: z.number().int().min(1).max(365),
    proposedStartDate: zDateInput.optional(),
    validUntil: zDateInput.optional(),
    terms: zOptionalText(4000),
    notes: zOptionalText(4000),
    paymentPlan: z.enum(PaymentPlan),
    milestones: z.array(milestoneInputSchema).max(10).optional(),
    isRecurring: z.boolean().default(false),
    recurrenceInterval: z.enum(RecurrenceInterval).optional(),
    visitsPerCycle: z.number().int().min(1).max(31).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.paymentPlan === 'MILESTONES') {
      if (!value.milestones || value.milestones.length < 2) {
        ctx.addIssue({ code: 'custom', path: ['milestones'], message: 'Add at least two milestones, or choose full payment upfront.' });
      }
    } else if (value.milestones && value.milestones.length > 0) {
      ctx.addIssue({ code: 'custom', path: ['milestones'], message: 'Milestones are only used with the milestone payment plan.' });
    }
    if (value.isRecurring) {
      if (value.paymentPlan !== 'FULL_UPFRONT') {
        ctx.addIssue({
          code: 'custom',
          path: ['paymentPlan'],
          message: 'Recurring maintenance is paid one month at a time. Choose full payment upfront.',
        });
      }
      if (!value.visitsPerCycle) {
        ctx.addIssue({ code: 'custom', path: ['visitsPerCycle'], message: 'Enter the number of visits per month.' });
      }
    }
  });
export type QuotationInput = z.output<typeof quotationInputSchema>;

export const quotationListQuerySchema = pageQuerySchema.extend({ status: zEnumCsv(QuotationStatus).optional() });

// ---------------------------------------------------------------------------------------------------
// Bookings & jobs
// ---------------------------------------------------------------------------------------------------

export const bookingListQuerySchema = pageQuerySchema.extend({ status: zEnumCsv(BookingStatus).optional() });
export const leadListQuerySchema = pageQuerySchema.extend({ status: zEnumCsv(InviteStatus).optional() });

export const requestChangesSchema = z.object({ note: zText(2000) });

export const scheduleSchema = z
  .object({ scheduledStart: zDateTime, scheduledEnd: zDateTime })
  .superRefine((value, ctx) => {
    if (value.scheduledEnd.getTime() <= value.scheduledStart.getTime()) {
      ctx.addIssue({ code: 'custom', path: ['scheduledEnd'], message: 'The end must be after the start.' });
    }
    if (value.scheduledEnd.getTime() - value.scheduledStart.getTime() > 366 * 86_400_000) {
      ctx.addIssue({ code: 'custom', path: ['scheduledEnd'], message: 'A schedule can span at most one year.' });
    }
  });

export const progressSchema = z.object({
  title: zText(120),
  body: zOptionalText(4000),
  percentComplete: z.number().int().min(0).max(100).optional(),
  photoMediaIds: z.array(zId).max(10).default([]),
});

export const completeJobSchema = z.object({
  summary: zText(4000),
  photoMediaIds: z.array(zId).min(1, 'Add at least one photo of the finished work.').max(12),
});

export const submitMilestoneSchema = z.object({ note: zOptionalText(1000) });

export const calendarQuerySchema = z.object({
  from: zDateInput.optional(),
  to: zDateInput.optional(),
});

// ---------------------------------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------------------------------

export const conversationListQuerySchema = pageQuerySchema.extend({ projectId: zId.optional() });
export const createConversationSchema = z.object({ projectId: zId, professionalId: zId.optional() });
export const messageListQuerySchema = z.object({
  /** Return messages newer than this message id (polling). */
  after: zId.optional(),
  /** Return messages older than this message id (history). */
  before: zId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export const sendMessageSchema = z
  .object({
    body: z.string().trim().max(4000).default(''),
    attachmentMediaIds: z.array(zId).max(5).default([]),
  })
  .superRefine((value, ctx) => {
    if (value.body.length === 0 && value.attachmentMediaIds.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['body'], message: 'Write a message or attach a photo.' });
    }
  });
