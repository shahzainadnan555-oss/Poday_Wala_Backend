/**
 * Projects - shared constants: status groups and user-facing labels. OWNER: PROJECTS.
 */
import type { BookingStatus, InviteStatus, MilestoneStatus, ProjectStatus, QuotationStatus } from '../../lib/db';

/** Projects that professionals can still quote on. */
export const OPEN_FOR_QUOTES: readonly ProjectStatus[] = ['AWAITING_QUOTATIONS', 'QUOTATIONS_RECEIVED'];

/** Project statuses before any payment was made (the customer may still cancel freely). */
export const PRE_PAYMENT_PROJECT_STATUSES: readonly ProjectStatus[] = [
  'DRAFT',
  'SUBMITTED',
  'AWAITING_QUOTATIONS',
  'QUOTATIONS_RECEIVED',
  'PROFESSIONAL_SELECTED',
  'AWAITING_PAYMENT',
];

/** Project statuses that no longer change (except through support/finance). */
export const CLOSED_PROJECT_STATUSES: readonly ProjectStatus[] = ['COMPLETED', 'CANCELLED', 'REFUNDED'];

/** Quotations the customer can still accept or reject. */
export const ACTIVE_QUOTATION_STATUSES: readonly QuotationStatus[] = ['SUBMITTED', 'REVISED'];

/** Invites a professional can still act on. */
export const OPEN_INVITE_STATUSES: readonly InviteStatus[] = ['INVITED', 'VIEWED'];

/** Milestones whose money has been received. */
export const PAID_MILESTONE_STATUSES: readonly MilestoneStatus[] = ['PAID', 'IN_PROGRESS', 'SUBMITTED', 'APPROVED'];

/** Milestones still to be paid. */
export const UNPAID_MILESTONE_STATUSES: readonly MilestoneStatus[] = ['PENDING', 'AWAITING_PAYMENT'];

/** Booking statuses before work starts (the customer may cancel; a paid booking becomes REFUND_PENDING). */
export const CANCELLABLE_BOOKING_STATUSES: readonly BookingStatus[] = ['AWAITING_PAYMENT', 'CONFIRMED', 'SCHEDULED'];

/** Booking statuses in which the professional sees the exact address and contact details (paid, active or done). */
export const ADDRESS_VISIBLE_BOOKING_STATUSES: readonly BookingStatus[] = [
  'CONFIRMED',
  'SCHEDULED',
  'IN_PROGRESS',
  'AWAITING_CUSTOMER_APPROVAL',
  'COMPLETED',
  'DISPUTED',
];

/** Booking statuses in which money can be collected. */
export const PAYABLE_BOOKING_STATUSES: readonly BookingStatus[] = ['AWAITING_PAYMENT', 'CONFIRMED', 'SCHEDULED', 'IN_PROGRESS', 'AWAITING_CUSTOMER_APPROVAL'];

/** Booking statuses that can be disputed (something was paid and the booking is not closed). */
export const DISPUTABLE_BOOKING_STATUSES: readonly BookingStatus[] = [
  'CONFIRMED',
  'SCHEDULED',
  'IN_PROGRESS',
  'AWAITING_CUSTOMER_APPROVAL',
  'COMPLETED',
  'REFUND_PENDING',
];

/** Active (non-closed) booking statuses used by recurring cycles. */
export const RECURRING_ACTIVE_BOOKING_STATUSES: readonly BookingStatus[] = ['CONFIRMED', 'SCHEDULED', 'IN_PROGRESS'];

export const PROJECT_STATUS_LABELS: Record<ProjectStatus, string> = {
  DRAFT: 'Draft',
  SUBMITTED: 'Submitted',
  AWAITING_QUOTATIONS: 'Preparing quotation',
  QUOTATIONS_RECEIVED: 'Quotation ready',
  PROFESSIONAL_SELECTED: 'Quotation accepted',
  AWAITING_PAYMENT: 'Awaiting payment',
  PAID: 'Paid - scheduling',
  SCHEDULED: 'Scheduled',
  IN_PROGRESS: 'In progress',
  AWAITING_CUSTOMER_APPROVAL: 'Ready for your approval',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  DISPUTED: 'Dispute open',
  REFUND_PENDING: 'Refund pending',
  REFUNDED: 'Refunded',
};

/** Timeline wording for the event that moved a project INTO a status. */
export const PROJECT_EVENT_LABELS: Record<ProjectStatus, string> = {
  DRAFT: 'Request created',
  SUBMITTED: 'Request submitted',
  AWAITING_QUOTATIONS: 'Sent to Poday Wala',
  QUOTATIONS_RECEIVED: 'Quotation received',
  PROFESSIONAL_SELECTED: 'Quotation accepted',
  AWAITING_PAYMENT: 'Waiting for payment',
  PAID: 'Payment received',
  SCHEDULED: 'Work scheduled',
  IN_PROGRESS: 'Work in progress',
  AWAITING_CUSTOMER_APPROVAL: 'Work marked as complete',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  DISPUTED: 'Dispute opened',
  REFUND_PENDING: 'Refund requested',
  REFUNDED: 'Refunded',
};

export const BOOKING_STATUS_LABELS: Record<BookingStatus, string> = {
  AWAITING_PAYMENT: 'Awaiting payment',
  CONFIRMED: 'Confirmed',
  SCHEDULED: 'Scheduled',
  IN_PROGRESS: 'In progress',
  AWAITING_CUSTOMER_APPROVAL: 'Awaiting approval',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
  DISPUTED: 'Dispute open',
  REFUND_PENDING: 'Refund pending',
  REFUNDED: 'Refunded',
};

export const QUOTATION_STATUS_LABELS: Record<QuotationStatus, string> = {
  SUBMITTED: 'Submitted',
  REVISED: 'Revised',
  WITHDRAWN: 'Withdrawn',
  ACCEPTED: 'Accepted',
  REJECTED: 'Declined',
  EXPIRED: 'Expired',
};

export const MILESTONE_STATUS_LABELS: Record<MilestoneStatus, string> = {
  PENDING: 'Upcoming',
  AWAITING_PAYMENT: 'Payment due',
  PAID: 'Paid',
  IN_PROGRESS: 'In progress',
  SUBMITTED: 'Submitted for approval',
  APPROVED: 'Approved',
  DISPUTED: 'Disputed',
};

export const INVITE_STATUS_LABELS: Record<InviteStatus, string> = {
  INVITED: 'New',
  VIEWED: 'Viewed',
  DECLINED: 'Declined',
  QUOTED: 'Quoted',
  EXPIRED: 'Closed',
};

/** Honest label shown with every Poday Wala quotation (ARCHITECTURE.md §2 rule 6). */
export const QUOTATION_KIND_LABEL = 'Poday Wala quotation';
/** Honest label for AI visuals. */
export const AI_DESIGN_LABEL = 'AI visual concept - not a construction drawing';
/** Honest label for estimates. */
export const INDICATIVE_ESTIMATE_LABEL = 'Indicative estimate - the final price is in your Poday Wala quotation';

/** Setting keys used by this module beyond the typed ones in src/lib/settings.ts (fallbacks apply when unset). */
export const PROJECT_SETTINGS = {
  /** Days an unanswered invite stays open. */
  inviteExpiryDays: { key: 'projects.inviteExpiryDays', fallback: 7 },
  /** Extra professionals a customer may invite by hand to one project. */
  maxManualInvites: { key: 'projects.maxManualInvites', fallback: 5 },
  /** Hours after the professional marks work complete before the first approval reminder. */
  approvalReminderAfterHours: { key: 'projects.approvalReminderAfterHours', fallback: 48 },
  /** Hours between approval reminders. */
  approvalReminderEveryHours: { key: 'projects.approvalReminderEveryHours', fallback: 72 },
  /** Reminders before admins are asked to follow up (completion is never auto-approved). */
  approvalReminderMax: { key: 'projects.approvalReminderMax', fallback: 3 },
  /** Days a submitted project without matches keeps being re-matched. */
  rematchWindowDays: { key: 'projects.rematchWindowDays', fallback: 14 },
} as const;
