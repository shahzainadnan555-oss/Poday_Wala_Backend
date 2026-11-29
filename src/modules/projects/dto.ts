/**
 * Projects - DTO mappers and the Prisma selections they need. OWNER: PROJECTS.
 *
 * Never returns raw rows. Privacy rules enforced here:
 * - professionals see the customer's first name, city and area only; the exact address, map pin, full
 *   name and phone are revealed only while a booking with them is paid and active (ADDRESS_VISIBLE_*);
 * - private photos (PROJECT_PHOTO, AI images, chat attachments) are returned as short-lived signed URLs;
 * - money is whole PKR.
 *
 * SINGLE-VENDOR: the "professional" of every quotation / booking is the hidden house team ("Poday Wala").
 * Customer DTOs keep the old fields for one release (targetProfessional: null, noMatches: false,
 * canInvite: false) and add siteVisitAt, assignedTeamLead, quotation (project) and team (booking).
 * Staff (admin) views use toStaffJobDTO - full address and contact, no money split.
 */
import type {
  BookingStatus,
  MediaAsset,
  MilestoneStatus,
  PaymentPlan,
  PaymentPurpose,
  Prisma,
  ProjectPhotoKind,
  ProjectStatus,
  QuotationStatus,
} from '../../lib/db';
import { prisma } from '../../lib/db';
import { mediaUrl } from '../media/service';
import {
  ACTIVE_QUOTATION_STATUSES,
  ADDRESS_VISIBLE_BOOKING_STATUSES,
  AI_DESIGN_LABEL,
  BOOKING_STATUS_LABELS,
  CANCELLABLE_BOOKING_STATUSES,
  DISPUTABLE_BOOKING_STATUSES,
  INDICATIVE_ESTIMATE_LABEL,
  INVITE_STATUS_LABELS,
  MILESTONE_STATUS_LABELS,
  OPEN_FOR_QUOTES,
  PAID_MILESTONE_STATUSES,
  PAYABLE_BOOKING_STATUSES,
  PROJECT_EVENT_LABELS,
  PROJECT_STATUS_LABELS,
  QUOTATION_KIND_LABEL,
  QUOTATION_STATUS_LABELS,
  RECURRING_ACTIVE_BOOKING_STATUSES,
} from './constants';
import { assignmentInclude, firstWord, toJobTeam, type JobTeamDTO } from './house-team';
import { firstName } from './notifications';

// ---------------------------------------------------------------------------------------------------
// Shared selections
// ---------------------------------------------------------------------------------------------------

export const placeSelect = { id: true, name: true, slug: true } satisfies Prisma.CitySelect;
export const categorySelect = { id: true, slug: true, name: true, shortName: true, icon: true } satisfies Prisma.CategorySelect;
export const serviceSelect = { id: true, slug: true, name: true, categoryId: true } satisfies Prisma.ServiceSelect;
export const mediaSelect = { id: true, storageKey: true, visibility: true, width: true, height: true, mimeType: true } satisfies Prisma.MediaAssetSelect;

export const proSummarySelect = {
  id: true,
  userId: true,
  displayName: true,
  businessName: true,
  verificationStatus: true,
  ratingAvg: true,
  ratingCount: true,
  completedJobsCount: true,
  experienceYears: true,
  avatarMedia: { select: mediaSelect },
  city: { select: placeSelect },
} satisfies Prisma.ProfessionalProfileSelect;

type PlaceRow = { id: string; name: string; slug: string };
type MediaRow = Pick<MediaAsset, 'id' | 'storageKey' | 'visibility' | 'width' | 'height' | 'mimeType'>;
export type ProSummaryRow = Prisma.ProfessionalProfileGetPayload<{ select: typeof proSummarySelect }>;

// ---------------------------------------------------------------------------------------------------
// Small DTOs
// ---------------------------------------------------------------------------------------------------

export interface PlaceRefDTO {
  id: string;
  name: string;
  slug: string;
}

export interface CategoryRefDTO {
  id: string;
  slug: string;
  name: string;
  shortName: string;
  icon: string | null;
}

export interface ServiceRefDTO {
  id: string;
  slug: string;
  name: string;
  categoryId: string;
}

export interface PhotoDTO {
  /** Row id (ProjectPhoto / ProgressPhoto). */
  id: string;
  mediaId: string;
  url: string;
  width: number;
  height: number;
}

export interface ProjectPhotoDTO extends PhotoDTO {
  kind: ProjectPhotoKind;
  caption: string | null;
}

export interface ProfessionalSummaryDTO {
  id: string;
  displayName: string;
  businessName: string | null;
  avatarUrl: string | null;
  /** Only APPROVED (verified) profiles show the "Verified" badge. */
  verified: boolean;
  ratingAvg: number;
  ratingCount: number;
  completedJobsCount: number;
  experienceYears: number;
  city: PlaceRefDTO | null;
}

/** A hint telling the user what happens next (list cards & detail headers). */
export interface NextActionDTO {
  code: string;
  label: string;
  /** App route (ARCHITECTURE.md §8) or null. */
  route: string | null;
  /** true when the user must act (highlight it). */
  actionRequired: boolean;
}

/** What to pay next (open `/pay?purpose=&referenceId=`). */
export interface PaymentTargetDTO {
  purpose: Extract<PaymentPurpose, 'BOOKING' | 'MILESTONE'>;
  referenceId: string;
  /** Server-side amount at the time of the response (the payments screen re-reads it). */
  amount: number;
  milestoneId: string;
  /** Ready-made app route to the payment screen. */
  route: string;
}

export function toPlace(row: PlaceRow | null | undefined): PlaceRefDTO | null {
  return row ? { id: row.id, name: row.name, slug: row.slug } : null;
}

export function toPhoto(id: string, media: MediaRow): PhotoDTO {
  return { id, mediaId: media.id, url: mediaUrl(media), width: media.width, height: media.height };
}

export function toProSummary(row: ProSummaryRow): ProfessionalSummaryDTO {
  return {
    id: row.id,
    displayName: row.displayName,
    businessName: row.businessName,
    avatarUrl: row.avatarMedia ? mediaUrl(row.avatarMedia) : null,
    verified: row.verificationStatus === 'APPROVED',
    ratingAvg: Math.round(row.ratingAvg * 10) / 10,
    ratingCount: row.ratingCount,
    completedJobsCount: row.completedJobsCount,
    experienceYears: row.experienceYears,
    city: toPlace(row.city),
  };
}

/** "12 Dec" in Pakistan time. */
export function formatKarachiDay(date: Date): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', day: 'numeric', month: 'short' }).format(date);
}

const iso = (date: Date | null | undefined): string | null => (date ? date.toISOString() : null);

export function payRoute(purpose: PaymentTargetDTO['purpose'], referenceId: string, bookingId: string): string {
  return `/pay?purpose=${purpose}&referenceId=${referenceId}&returnTo=${encodeURIComponent(`/booking/${bookingId}`)}`;
}

// ---------------------------------------------------------------------------------------------------
// Milestones & payment targets
// ---------------------------------------------------------------------------------------------------

interface MilestoneLike {
  id: string;
  sequence: number;
  status: MilestoneStatus;
  amount: number;
}

interface BookingPaymentLike {
  id: string;
  status: BookingStatus;
  paymentPlan: PaymentPlan;
  isRecurring: boolean;
  totalAmount: number;
}

/** True when every milestone before `milestone` has been paid (milestones are paid in sequence). */
export function previousMilestonesPaid(milestones: readonly MilestoneLike[], milestone: MilestoneLike): boolean {
  return milestones.filter((m) => m.sequence < milestone.sequence).every((m) => PAID_MILESTONE_STATUSES.includes(m.status));
}

/** The next payment the customer can make on a booking, or null. */
export function nextPaymentTarget(booking: BookingPaymentLike, milestones: readonly MilestoneLike[]): PaymentTargetDTO | null {
  if (!PAYABLE_BOOKING_STATUSES.includes(booking.status)) return null;
  const sorted = [...milestones].sort((a, b) => a.sequence - b.sequence);
  const due = sorted.find((m) => m.status === 'AWAITING_PAYMENT' && previousMilestonesPaid(sorted, m));
  if (!due) return null;
  if (booking.paymentPlan === 'FULL_UPFRONT' && !booking.isRecurring) {
    if (booking.status !== 'AWAITING_PAYMENT') return null;
    return { purpose: 'BOOKING', referenceId: booking.id, amount: booking.totalAmount, milestoneId: due.id, route: payRoute('BOOKING', booking.id, booking.id) };
  }
  return { purpose: 'MILESTONE', referenceId: due.id, amount: due.amount, milestoneId: due.id, route: payRoute('MILESTONE', due.id, booking.id) };
}

/** Sum of paid milestones. */
export function paidAmountOf(milestones: readonly MilestoneLike[]): number {
  return milestones.filter((m) => PAID_MILESTONE_STATUSES.includes(m.status)).reduce((sum, m) => sum + m.amount, 0);
}

// ---------------------------------------------------------------------------------------------------
// Next-action hints (customer)
// ---------------------------------------------------------------------------------------------------

/** Booking fields used for hints. */
export interface BookingHintRow extends BookingPaymentLike {
  scheduledStart: Date | null;
  milestones: Array<MilestoneLike & { title: string }>;
  _count: { reviews: number };
}

/** Customer-facing "what's next" for a project. */
export function customerNextAction(input: {
  id: string;
  status: ProjectStatus;
  noMatches: boolean;
  invitedCount: number;
  activeQuotationCount: number;
  activeQuotationId?: string | null;
  booking: BookingHintRow | null;
}): NextActionDTO | null {
  const { id, status, booking } = input;
  const projectRoute = `/project/${id}`;
  const bookingRoute = booking ? `/booking/${booking.id}` : projectRoute;
  switch (status) {
    case 'DRAFT':
      return { code: 'FINISH_REQUEST', label: 'Finish and submit your request', route: `/request/new?projectId=${id}`, actionRequired: true };
    case 'SUBMITTED':
    case 'AWAITING_QUOTATIONS':
    case 'QUOTATIONS_RECEIVED': {
      if (input.activeQuotationCount > 0) {
        return {
          code: 'REVIEW_QUOTATIONS',
          label: 'Review your quotation',
          route: input.activeQuotationId ? `/quotation/${input.activeQuotationId}` : projectRoute,
          actionRequired: true,
        };
      }
      return { code: 'WAITING_FOR_QUOTATIONS', label: 'Poday Wala is preparing your quotation', route: projectRoute, actionRequired: false };
    }
    case 'PROFESSIONAL_SELECTED':
    case 'AWAITING_PAYMENT': {
      const target = booking ? nextPaymentTarget(booking, booking.milestones) : null;
      return { code: 'PAYMENT_PENDING', label: 'Pay to confirm', route: target?.route ?? bookingRoute, actionRequired: true };
    }
    case 'PAID':
      return { code: 'AWAITING_SCHEDULE', label: 'We are scheduling your job', route: bookingRoute, actionRequired: false };
    case 'SCHEDULED':
      return {
        code: 'SCHEDULED',
        label: booking?.scheduledStart ? `Work scheduled for ${formatKarachiDay(booking.scheduledStart)}` : 'Work scheduled',
        route: bookingRoute,
        actionRequired: false,
      };
    case 'IN_PROGRESS':
    case 'AWAITING_CUSTOMER_APPROVAL': {
      if (booking) {
        if (booking.milestones.some((m) => m.status === 'SUBMITTED') && status === 'IN_PROGRESS') {
          return { code: 'APPROVE_MILESTONE', label: 'Approve milestone', route: bookingRoute, actionRequired: true };
        }
        const target = nextPaymentTarget(booking, booking.milestones);
        if (target) {
          return { code: 'PAYMENT_PENDING', label: 'Milestone payment due', route: target.route, actionRequired: true };
        }
      }
      if (status === 'AWAITING_CUSTOMER_APPROVAL') {
        return { code: 'APPROVE_COMPLETION', label: 'Approve the completed work', route: bookingRoute, actionRequired: true };
      }
      return { code: 'IN_PROGRESS', label: 'Work in progress', route: bookingRoute, actionRequired: false };
    }
    case 'COMPLETED':
      if (booking && booking._count.reviews === 0) {
        return { code: 'LEAVE_REVIEW', label: 'Leave a review', route: `/review/new?bookingId=${booking.id}`, actionRequired: true };
      }
      return null;
    case 'DISPUTED':
      return { code: 'DISPUTE_OPEN', label: 'Dispute under review by Poday Wala support', route: bookingRoute, actionRequired: false };
    case 'REFUND_PENDING':
      return { code: 'REFUND_PENDING', label: 'Refund in progress', route: bookingRoute, actionRequired: false };
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------------
// Projects (customer)
// ---------------------------------------------------------------------------------------------------

export const bookingHintSelect = {
  id: true,
  ref: true,
  status: true,
  paymentPlan: true,
  isRecurring: true,
  totalAmount: true,
  scheduledStart: true,
  milestones: { select: { id: true, sequence: true, status: true, amount: true, title: true }, orderBy: { sequence: 'asc' } },
  _count: { select: { reviews: true } },
} satisfies Prisma.BookingSelect;

export const projectListInclude = {
  city: { select: placeSelect },
  area: { select: placeSelect },
  categories: { select: { category: { select: categorySelect } } },
  photos: { take: 1, orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }], select: { id: true, media: { select: mediaSelect } } },
  booking: { select: bookingHintSelect },
  _count: {
    select: {
      photos: true,
      invites: true,
      quotations: { where: { status: { in: [...ACTIVE_QUOTATION_STATUSES] } } },
    },
  },
} satisfies Prisma.ProjectInclude;
export type ProjectListRow = Prisma.ProjectGetPayload<{ include: typeof projectListInclude }>;

export interface ProjectSummaryDTO {
  id: string;
  ref: string;
  title: string;
  status: ProjectStatus;
  statusLabel: string;
  source: string;
  propertyType: string;
  city: PlaceRefDTO | null;
  area: PlaceRefDTO | null;
  categories: CategoryRefDTO[];
  budgetMin: number | null;
  budgetMax: number | null;
  coverPhotoUrl: string | null;
  photoCount: number;
  invitedCount: number;
  activeQuotationCount: number;
  booking: { id: string; ref: string; status: BookingStatus; statusLabel: string; totalAmount: number } | null;
  noMatches: boolean;
  nextAction: NextActionDTO | null;
  submittedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export function toProjectSummary(row: ProjectListRow): ProjectSummaryDTO {
  const cover = row.photos[0];
  return {
    id: row.id,
    ref: row.ref,
    title: row.title,
    status: row.status,
    statusLabel: PROJECT_STATUS_LABELS[row.status],
    source: row.source,
    propertyType: row.propertyType,
    city: toPlace(row.city),
    area: toPlace(row.area),
    categories: row.categories.map((c) => c.category),
    budgetMin: row.budgetMin,
    budgetMax: row.budgetMax,
    coverPhotoUrl: cover ? mediaUrl(cover.media) : null,
    photoCount: row._count.photos,
    invitedCount: row._count.invites,
    activeQuotationCount: row._count.quotations,
    booking: row.booking
      ? {
          id: row.booking.id,
          ref: row.booking.ref,
          status: row.booking.status,
          statusLabel: BOOKING_STATUS_LABELS[row.booking.status],
          totalAmount: row.booking.totalAmount,
        }
      : null,
    noMatches: false,
    nextAction: customerNextAction({
      id: row.id,
      status: row.status,
      noMatches: false,
      invitedCount: row._count.invites,
      activeQuotationCount: row._count.quotations,
      booking: row.booking,
    }),
    submittedAt: iso(row.submittedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const projectDetailInclude = {
  city: { select: placeSelect },
  area: { select: placeSelect },
  address: { include: { area: { select: placeSelect }, city: { select: placeSelect } } },
  categories: { select: { category: { select: categorySelect } } },
  services: { select: { service: { select: serviceSelect } } },
  photos: { orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }], include: { media: { select: mediaSelect } } },
  statusEvents: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  invites: { select: { status: true } },
  quotations: { select: { id: true, ref: true, status: true, revision: true, total: true, estimatedDays: true, validUntil: true, submittedAt: true, updatedAt: true } },
  booking: { select: bookingHintSelect },
  aiDesign: { select: { id: true, sessionId: true, description: true, resultMedia: { select: mediaSelect } } },
} satisfies Prisma.ProjectInclude;
export type ProjectDetailRow = Prisma.ProjectGetPayload<{ include: typeof projectDetailInclude }>;

export interface TimelineEventDTO {
  id: string;
  status: ProjectStatus;
  fromStatus: ProjectStatus | null;
  label: string;
  note: string | null;
  byYou: boolean;
  createdAt: string;
}

export interface AiDesignLinkDTO {
  generationId: string;
  sessionId: string;
  imageUrl: string | null;
  description: string | null;
  /** "AI visual concept - not a construction drawing" */
  label: string;
  route: string;
}

export interface ProjectDetailDTO extends ProjectSummaryDTO {
  description: string | null;
  services: ServiceRefDTO[];
  plotSize: string | null;
  areaSqft: number | null;
  dimensions: unknown;
  addressId: string | null;
  addressText: string | null;
  lat: number | null;
  lng: number | null;
  preferredStartDate: string | null;
  siteVisitRequested: boolean;
  isCorporate: boolean;
  corporateInfo: unknown;
  photos: ProjectPhotoDTO[];
  aiDesign: AiDesignLinkDTO | null;
  indicativeEstimate: { label: string; data: unknown } | null;
  materialsList: unknown;
  invites: { total: number; viewed: number; declined: number; quoted: number; expired: number };
  quotations: { total: number; active: number; lowestTotal: number | null; fastestDays: number | null };
  /** Always null (single-vendor; kept for one release). */
  targetProfessional: ProfessionalSummaryDTO | null;
  /** The Poday Wala quotation (latest revision), if one was sent. */
  quotation: QuotationSummaryDTO | null;
  /** Planned site visit (set by staff). */
  siteVisitAt: string | null;
  siteVisitNote: string | null;
  /** First name of the crew lead once the team is assigned. */
  assignedTeamLead: { firstName: string } | null;
  timeline: TimelineEventDTO[];
  cancelledReason: string | null;
  cancelledAt: string | null;
  completedAt: string | null;
  actions: {
    canEdit: boolean;
    /** Categories and location can change only before the request is sent to professionals. */
    canEditScope: boolean;
    canSubmit: boolean;
    canCancel: boolean;
    canInvite: boolean;
    canCompareQuotations: boolean;
  };
}

/** The customer's view of the Poday Wala quotation of a project. */
export interface QuotationSummaryDTO {
  id: string;
  ref: string;
  status: QuotationStatus;
  statusLabel: string;
  revision: number;
  total: number;
  estimatedDays: number | null;
  validUntil: string;
  isExpired: boolean;
  submittedAt: string;
  route: string;
}

/** Extra customer-detail data loaded beside the main include. */
export interface CustomerProjectExtras {
  assignedTeamLead: { firstName: string } | null;
}

/** Loads {@link CustomerProjectExtras} (team lead of the project's booking). */
export async function loadCustomerProjectExtras(row: { booking: { id: string } | null }): Promise<CustomerProjectExtras> {
  if (!row.booking) return { assignedTeamLead: null };
  const lead = await prisma.jobAssignment.findFirst({ where: { bookingId: row.booking.id, isLead: true }, select: { teamMember: { select: { name: true } } } });
  return { assignedTeamLead: lead ? { firstName: firstWord(lead.teamMember.name) } : null };
}

export function toProjectDetail(row: ProjectDetailRow, viewerUserId: string, extras: CustomerProjectExtras = { assignedTeamLead: null }, now = new Date()): ProjectDetailDTO {
  const count = (status: string) => row.invites.filter((invite) => invite.status === status).length;
  const active = row.quotations.filter((q) => ACTIVE_QUOTATION_STATUSES.includes(q.status) && q.validUntil > now);
  const hasQuotations = row.quotations.length > 0;
  const preQuote = row.status === 'DRAFT' || ((row.status === 'SUBMITTED' || row.status === 'AWAITING_QUOTATIONS') && !hasQuotations);
  const summary = toProjectSummary({
    ...row,
    photos: row.photos.slice(0, 1),
    _count: { photos: row.photos.length, invites: row.invites.length, quotations: active.length },
  });
  const latest = [...row.quotations].filter((q) => q.status !== 'WITHDRAWN').sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0] ?? null;
  if (summary.nextAction?.code === 'REVIEW_QUOTATIONS' && active[0]) summary.nextAction.route = `/quotation/${active[0].id}`;
  return {
    ...summary,
    description: row.description,
    services: row.services.map((s) => s.service),
    plotSize: row.plotSize,
    areaSqft: row.areaSqft,
    dimensions: row.dimensions ?? null,
    addressId: row.addressId,
    addressText: row.addressText,
    lat: row.lat,
    lng: row.lng,
    preferredStartDate: iso(row.preferredStartDate),
    siteVisitRequested: row.siteVisitRequested,
    isCorporate: row.isCorporate,
    corporateInfo: row.corporateInfo ?? null,
    photos: row.photos.map((photo) => ({ ...toPhoto(photo.id, photo.media), kind: photo.kind, caption: photo.caption })),
    aiDesign: row.aiDesign
      ? {
          generationId: row.aiDesign.id,
          sessionId: row.aiDesign.sessionId,
          imageUrl: row.aiDesign.resultMedia ? mediaUrl(row.aiDesign.resultMedia) : null,
          description: row.aiDesign.description,
          label: AI_DESIGN_LABEL,
          route: `/design/${row.aiDesign.sessionId}`,
        }
      : null,
    indicativeEstimate: row.indicativeEstimate ? { label: INDICATIVE_ESTIMATE_LABEL, data: row.indicativeEstimate } : null,
    materialsList: row.materialsList ?? null,
    invites: { total: row.invites.length, viewed: count('VIEWED'), declined: count('DECLINED'), quoted: count('QUOTED'), expired: count('EXPIRED') },
    quotations: {
      total: row.quotations.filter((q) => q.status !== 'WITHDRAWN').length,
      active: active.length,
      lowestTotal: active.length ? Math.min(...active.map((q) => q.total)) : null,
      fastestDays: active.some((q) => q.estimatedDays) ? Math.min(...active.map((q) => q.estimatedDays ?? Number.POSITIVE_INFINITY)) : null,
    },
    targetProfessional: null,
    quotation: latest
      ? {
          id: latest.id,
          ref: latest.ref,
          status: latest.status,
          statusLabel: isQuotationExpired(latest, now) && latest.status !== 'EXPIRED' ? QUOTATION_STATUS_LABELS.EXPIRED : QUOTATION_STATUS_LABELS[latest.status],
          revision: latest.revision,
          total: latest.total,
          estimatedDays: latest.estimatedDays,
          validUntil: latest.validUntil.toISOString(),
          isExpired: isQuotationExpired(latest, now),
          submittedAt: latest.submittedAt.toISOString(),
          route: `/quotation/${latest.id}`,
        }
      : null,
    siteVisitAt: iso(row.siteVisitAt),
    siteVisitNote: row.siteVisitNote,
    assignedTeamLead: extras.assignedTeamLead,
    timeline: row.statusEvents.map((event) => ({
      id: event.id,
      status: event.toStatus,
      fromStatus: event.fromStatus,
      label: event.fromStatus === event.toStatus ? 'Update' : PROJECT_EVENT_LABELS[event.toStatus],
      note: event.note,
      byYou: event.actorUserId === viewerUserId,
      createdAt: event.createdAt.toISOString(),
    })),
    cancelledReason: row.cancelledReason,
    cancelledAt: iso(row.cancelledAt),
    completedAt: iso(row.completedAt),
    actions: {
      canEdit: preQuote,
      canEditScope: row.status === 'DRAFT',
      canSubmit: row.status === 'DRAFT',
      canCancel: ['DRAFT', 'SUBMITTED', 'AWAITING_QUOTATIONS', 'QUOTATIONS_RECEIVED', 'PROFESSIONAL_SELECTED', 'AWAITING_PAYMENT'].includes(row.status),
      canInvite: false,
      canCompareQuotations: row.quotations.some((q) => q.status !== 'WITHDRAWN'),
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// Quotations
// ---------------------------------------------------------------------------------------------------

export const quotationInclude = {
  lineItems: { orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }] },
  milestones: { orderBy: { sequence: 'asc' } },
  professional: { select: proSummarySelect },
} satisfies Prisma.QuotationInclude;
export type QuotationRow = Prisma.QuotationGetPayload<{ include: typeof quotationInclude }>;

export interface QuotationDTO {
  id: string;
  ref: string;
  projectId: string;
  status: QuotationStatus;
  statusLabel: string;
  /** Honest label: "Poday Wala quotation". */
  label: string;
  revision: number;
  professional: ProfessionalSummaryDTO;
  serviceDescription: string;
  lineItems: Array<{ id: string; type: string; description: string; quantity: number; unitLabel: string | null; unitPrice: number; total: number }>;
  breakdown: {
    materialCost: number;
    labourCost: number;
    transportCost: number;
    otherCharges: number;
    otherChargesNote: string | null;
    subtotal: number;
    discount: number;
    total: number;
  };
  total: number;
  estimatedDays: number | null;
  proposedStartDate: string | null;
  validUntil: string;
  isExpired: boolean;
  /** True when the customer can accept it right now. */
  canAccept: boolean;
  terms: string | null;
  notes: string | null;
  paymentPlan: PaymentPlan;
  milestones: Array<{ sequence: number; title: string; description: string | null; amount: number; dueAfterDays: number | null }>;
  recurring: { interval: string; visitsPerCycle: number | null; amountPerCycle: number } | null;
  flags: { lowestPrice: boolean; fastest: boolean };
  submittedAt: string;
  acceptedAt: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  withdrawnAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export function isQuotationExpired(q: { status: QuotationStatus; validUntil: Date }, now = new Date()): boolean {
  return q.status === 'EXPIRED' || (ACTIVE_QUOTATION_STATUSES.includes(q.status) && q.validUntil.getTime() <= now.getTime());
}

export function toQuotationDTO(
  q: QuotationRow,
  options: { projectStatus?: ProjectStatus; flags?: { lowestPrice: boolean; fastest: boolean }; now?: Date } = {},
): QuotationDTO {
  const now = options.now ?? new Date();
  const expired = isQuotationExpired(q, now);
  const subtotal = q.materialCost + q.labourCost + q.transportCost + q.otherCharges;
  return {
    id: q.id,
    ref: q.ref,
    projectId: q.projectId,
    status: q.status,
    statusLabel: expired && q.status !== 'EXPIRED' ? QUOTATION_STATUS_LABELS.EXPIRED : QUOTATION_STATUS_LABELS[q.status],
    label: QUOTATION_KIND_LABEL,
    revision: q.revision,
    professional: toProSummary(q.professional),
    serviceDescription: q.serviceDescription,
    lineItems: q.lineItems.map((item) => ({
      id: item.id,
      type: item.type,
      description: item.description,
      quantity: item.quantity,
      unitLabel: item.unitLabel,
      unitPrice: item.unitPrice,
      total: item.total,
    })),
    breakdown: {
      materialCost: q.materialCost,
      labourCost: q.labourCost,
      transportCost: q.transportCost,
      otherCharges: q.otherCharges,
      otherChargesNote: q.otherChargesNote,
      subtotal,
      discount: q.discount,
      total: q.total,
    },
    total: q.total,
    estimatedDays: q.estimatedDays,
    proposedStartDate: iso(q.proposedStartDate),
    validUntil: q.validUntil.toISOString(),
    isExpired: expired,
    canAccept:
      ACTIVE_QUOTATION_STATUSES.includes(q.status) &&
      !expired &&
      (options.projectStatus === undefined || OPEN_FOR_QUOTES.includes(options.projectStatus)),
    terms: q.terms,
    notes: q.notes,
    paymentPlan: q.paymentPlan,
    milestones: q.milestones.map((m) => ({
      sequence: m.sequence,
      title: m.title,
      description: m.description,
      amount: m.amount,
      dueAfterDays: m.dueAfterDays,
    })),
    recurring: q.isRecurring ? { interval: q.recurrenceInterval ?? 'MONTHLY', visitsPerCycle: q.visitsPerCycle, amountPerCycle: q.total } : null,
    flags: options.flags ?? { lowestPrice: false, fastest: false },
    submittedAt: q.submittedAt.toISOString(),
    acceptedAt: iso(q.acceptedAt),
    rejectedAt: iso(q.rejectedAt),
    rejectionReason: q.rejectionReason,
    withdrawnAt: iso(q.withdrawnAt),
    createdAt: q.createdAt.toISOString(),
    updatedAt: q.updatedAt.toISOString(),
  };
}

// ---------------------------------------------------------------------------------------------------
// Bookings (customer) and jobs (professional)
// ---------------------------------------------------------------------------------------------------

export const bookingDetailInclude = {
  project: {
    select: {
      id: true,
      ref: true,
      title: true,
      status: true,
      addressText: true,
      lat: true,
      lng: true,
      customerId: true,
      city: { select: placeSelect },
      area: { select: placeSelect },
      address: { select: { contactName: true, contactPhone: true } },
      categories: { select: { category: { select: categorySelect } } },
    },
  },
  customer: { select: { id: true, name: true, phone: true, avatarMedia: { select: mediaSelect } } },
  professional: { select: { ...proSummarySelect, user: { select: { phone: true } } } },
  milestones: { orderBy: { sequence: 'asc' } },
  progressUpdates: {
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 50,
    include: { photos: { orderBy: { sortOrder: 'asc' }, include: { media: { select: mediaSelect } } } },
  },
  assignments: { include: assignmentInclude },
  complaints: { where: { type: 'DISPUTE', status: { in: ['OPEN', 'IN_REVIEW', 'AWAITING_USER'] } }, select: { id: true, ref: true, status: true } },
  _count: { select: { reviews: true } },
} satisfies Prisma.BookingInclude;
export type BookingDetailRow = Prisma.BookingGetPayload<{ include: typeof bookingDetailInclude }>;

export interface MilestoneDTO {
  id: string;
  sequence: number;
  title: string;
  description: string | null;
  amount: number;
  status: MilestoneStatus;
  statusLabel: string;
  dueDate: string | null;
  paidAt: string | null;
  submittedAt: string | null;
  approvedAt: string | null;
  cycle: { start: string | null; end: string | null } | null;
}

export interface ProgressUpdateDTO {
  id: string;
  type: string;
  title: string;
  body: string | null;
  percentComplete: number | null;
  byProfessional: boolean;
  photos: PhotoDTO[];
  createdAt: string;
}

export interface BookingPaymentDTO {
  id: string;
  ref: string;
  purpose: PaymentPurpose;
  milestoneId: string | null;
  amount: number;
  method: string;
  status: string;
  paidAt: string | null;
  refundedAmount: number;
  invoiceId: string | null;
  createdAt: string;
}

export interface BookingCoreDTO {
  id: string;
  ref: string;
  status: BookingStatus;
  statusLabel: string;
  quotationId: string | null;
  totalAmount: number;
  paidAmount: number;
  outstandingAmount: number;
  paymentPlan: PaymentPlan;
  scheduledStart: string | null;
  scheduledEnd: string | null;
  startedAt: string | null;
  completedAt: string | null;
  approvedAt: string | null;
  cancelledAt: string | null;
  cancellationReason: string | null;
  recurring: {
    interval: string;
    visitsPerCycle: number | null;
    amountPerCycle: number | null;
    nextCycleAt: string | null;
    stoppedAt: string | null;
  } | null;
  milestones: MilestoneDTO[];
  progressUpdates: ProgressUpdateDTO[];
  payments: BookingPaymentDTO[];
  openDispute: { id: string; ref: string; status: string } | null;
  conversationId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A milestone with the customer's actions. */
export interface CustomerMilestoneDTO extends MilestoneDTO {
  /** This is the milestone to pay next (in sequence). */
  canPay: boolean;
  /** Submitted by the professional and waiting for your approval. */
  canApprove: boolean;
  payment: PaymentTargetDTO | null;
}

/** A milestone with the professional's actions. */
export interface JobMilestoneDTO extends MilestoneDTO {
  canSubmit: boolean;
}

export interface CustomerBookingDTO extends Omit<BookingCoreDTO, 'milestones'> {
  milestones: CustomerMilestoneDTO[];
  project: { id: string; ref: string; title: string; status: ProjectStatus; city: PlaceRefDTO | null; area: PlaceRefDTO | null; addressText: string | null };
  /** The house team summary ("Poday Wala"); kept for compatibility - show the brand, not a person. */
  professional: ProfessionalSummaryDTO & { phone: string | null };
  /** The Poday Wala crew for this job (lead first name + photo, member count). */
  team: { lead: { firstName: string; photoUrl: string | null } | null; memberCount: number };
  nextPayment: PaymentTargetDTO | null;
  nextAction: NextActionDTO | null;
  actions: {
    canCancel: boolean;
    /** Cancelling now creates a refund request (money was already paid). */
    cancelCreatesRefund: boolean;
    canApproveCompletion: boolean;
    canRequestChanges: boolean;
    canDispute: boolean;
    canReview: boolean;
    canStopRecurring: boolean;
    approvableMilestoneIds: string[];
  };
}

export interface JobDTO extends Omit<BookingCoreDTO, 'milestones'> {
  milestones: JobMilestoneDTO[];
  project: {
    id: string;
    ref: string;
    title: string;
    status: ProjectStatus;
    categories: CategoryRefDTO[];
    city: PlaceRefDTO | null;
    area: PlaceRefDTO | null;
    /** Exact address & pin only while the booking is paid and active. */
    addressText: string | null;
    lat: number | null;
    lng: number | null;
  };
  customer: { firstName: string; name: string | null; phone: string | null; avatarUrl: string | null };
  addressVisible: boolean;
  team: JobTeamDTO;
  actions: {
    canSchedule: boolean;
    canStart: boolean;
    canPostProgress: boolean;
    canComplete: boolean;
    canStopRecurring: boolean;
    submittableMilestoneIds: string[];
  };
}

export function toMilestoneDTO(m: BookingDetailRow['milestones'][number]): MilestoneDTO {
  return {
    id: m.id,
    sequence: m.sequence,
    title: m.title,
    description: m.description,
    amount: m.amount,
    status: m.status,
    statusLabel: MILESTONE_STATUS_LABELS[m.status],
    dueDate: iso(m.dueDate),
    paidAt: iso(m.paidAt),
    submittedAt: iso(m.submittedAt),
    approvedAt: iso(m.approvedAt),
    cycle: m.cycleStart || m.cycleEnd ? { start: iso(m.cycleStart), end: iso(m.cycleEnd) } : null,
  };
}

type PaymentRowForBooking = {
  id: string;
  ref: string;
  purpose: PaymentPurpose;
  referenceId: string;
  amount: number;
  method: string;
  status: string;
  paidAt: Date | null;
  refundedAmount: number;
  createdAt: Date;
  invoice: { id: string } | null;
};

function bookingCore(row: BookingDetailRow, payments: readonly PaymentRowForBooking[], conversationId: string | null): BookingCoreDTO {
  const paid = paidAmountOf(row.milestones);
  const dispute = row.complaints[0];
  return {
    id: row.id,
    ref: row.ref,
    status: row.status,
    statusLabel: BOOKING_STATUS_LABELS[row.status],
    quotationId: row.quotationId,
    totalAmount: row.totalAmount,
    paidAmount: paid,
    outstandingAmount: Math.max(0, row.totalAmount - paid),
    paymentPlan: row.paymentPlan,
    scheduledStart: iso(row.scheduledStart),
    scheduledEnd: iso(row.scheduledEnd),
    startedAt: iso(row.startedAt),
    completedAt: iso(row.completedAt),
    approvedAt: iso(row.approvedAt),
    cancelledAt: iso(row.cancelledAt),
    cancellationReason: row.cancellationReason,
    recurring: row.isRecurring
      ? {
          interval: row.recurrenceInterval ?? 'MONTHLY',
          visitsPerCycle: row.visitsPerCycle,
          amountPerCycle: row.cycleAmount,
          nextCycleAt: iso(row.nextCycleAt),
          stoppedAt: iso(row.recurringStoppedAt),
        }
      : null,
    milestones: row.milestones.map(toMilestoneDTO),
    progressUpdates: row.progressUpdates.map((update) => ({
      id: update.id,
      type: update.type,
      title: update.title,
      body: update.body,
      percentComplete: update.percentComplete,
      byProfessional: update.authorUserId !== row.customerId,
      photos: update.photos.map((photo) => toPhoto(photo.id, photo.media)),
      createdAt: update.createdAt.toISOString(),
    })),
    payments: payments.map((p) => ({
      id: p.id,
      ref: p.ref,
      purpose: p.purpose,
      milestoneId: p.purpose === 'MILESTONE' ? p.referenceId : null,
      amount: p.amount,
      method: p.method,
      status: p.status,
      paidAt: iso(p.paidAt),
      refundedAmount: p.refundedAmount,
      invoiceId: p.invoice?.id ?? null,
      createdAt: p.createdAt.toISOString(),
    })),
    openDispute: dispute ? { id: dispute.id, ref: dispute.ref, status: dispute.status } : null,
    conversationId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const canStopRecurring = (row: BookingDetailRow): boolean =>
  row.isRecurring && !row.recurringStoppedAt && (row.status === 'AWAITING_PAYMENT' || RECURRING_ACTIVE_BOOKING_STATUSES.includes(row.status));

export function toCustomerBookingDTO(row: BookingDetailRow, payments: readonly PaymentRowForBooking[], conversationId: string | null): CustomerBookingDTO {
  const allPaid = row.milestones.every((m) => PAID_MILESTONE_STATUSES.includes(m.status));
  const addressVisible = ADDRESS_VISIBLE_BOOKING_STATUSES.includes(row.status);
  const hint = customerNextAction({
    id: row.project.id,
    status: row.project.status,
    noMatches: false,
    invitedCount: 0,
    activeQuotationCount: 0,
    booking: { ...row, milestones: row.milestones, _count: row._count },
  });
  const next = nextPaymentTarget(row, row.milestones);
  const approvable =
    row.status === 'IN_PROGRESS' || row.status === 'AWAITING_CUSTOMER_APPROVAL' ? row.milestones.filter((m) => m.status === 'SUBMITTED').map((m) => m.id) : [];
  const core = bookingCore(row, payments, conversationId);
  return {
    ...core,
    milestones: core.milestones.map((m) => ({
      ...m,
      canPay: next?.milestoneId === m.id,
      canApprove: approvable.includes(m.id),
      payment: next?.milestoneId === m.id ? next : null,
    })),
    project: {
      id: row.project.id,
      ref: row.project.ref,
      title: row.project.title,
      status: row.project.status,
      city: toPlace(row.project.city),
      area: toPlace(row.project.area),
      addressText: row.project.addressText,
    },
    professional: { ...toProSummary(row.professional), phone: addressVisible ? row.professional.user.phone : null },
    team: (() => {
      const team = toJobTeam(row.assignments, { showPhones: false });
      return { lead: team.lead ? { firstName: team.lead.firstName, photoUrl: null } : null, memberCount: team.members.length };
    })(),
    nextPayment: next,
    nextAction: hint,
    actions: {
      canCancel: CANCELLABLE_BOOKING_STATUSES.includes(row.status),
      cancelCreatesRefund: row.status === 'CONFIRMED' || row.status === 'SCHEDULED',
      canApproveCompletion: row.status === 'AWAITING_CUSTOMER_APPROVAL' && allPaid,
      canRequestChanges: row.status === 'AWAITING_CUSTOMER_APPROVAL',
      canDispute: DISPUTABLE_BOOKING_STATUSES.includes(row.status) && row.complaints.length === 0,
      canReview: row.status === 'COMPLETED' && row._count.reviews === 0,
      canStopRecurring: canStopRecurring(row),
      approvableMilestoneIds: approvable,
    },
  };
}

/** Staff view of a house job (address and contact always visible to Poday Wala staff). */
export function toJobDTO(row: BookingDetailRow, payments: readonly PaymentRowForBooking[], conversationId: string | null): JobDTO {
  const addressVisible = true;
  const sorted = row.milestones;
  const submittable =
    row.status === 'IN_PROGRESS'
      ? sorted
          .filter((m) => (m.status === 'PAID' || m.status === 'IN_PROGRESS') && sorted.filter((p) => p.sequence < m.sequence).every((p) => p.status === 'SUBMITTED' || p.status === 'APPROVED'))
          .map((m) => m.id)
      : [];
  const core = bookingCore(row, payments, conversationId);
  return {
    ...core,
    milestones: core.milestones.map((m) => ({ ...m, canSubmit: submittable.includes(m.id) })),
    project: {
      id: row.project.id,
      ref: row.project.ref,
      title: row.project.title,
      status: row.project.status,
      categories: row.project.categories.map((c) => c.category),
      city: toPlace(row.project.city),
      area: toPlace(row.project.area),
      addressText: addressVisible ? row.project.addressText : null,
      lat: addressVisible ? row.project.lat : null,
      lng: addressVisible ? row.project.lng : null,
    },
    customer: {
      firstName: firstName(row.customer.name),
      name: addressVisible ? (row.project.address?.contactName ?? row.customer.name) : null,
      phone: addressVisible ? (row.project.address?.contactPhone ?? row.customer.phone) : null,
      avatarUrl: row.customer.avatarMedia ? mediaUrl(row.customer.avatarMedia) : null,
    },
    addressVisible,
    team: toJobTeam(row.assignments),
    actions: {
      canSchedule: row.status === 'CONFIRMED' || row.status === 'SCHEDULED',
      canStart: row.status === 'CONFIRMED' || row.status === 'SCHEDULED',
      canPostProgress: row.status === 'IN_PROGRESS',
      canComplete: row.status === 'IN_PROGRESS',
      canStopRecurring: canStopRecurring(row),
      submittableMilestoneIds: submittable,
    },
  };
}

/** Booking list item (customer "My bookings" and professional "Jobs"). */
export const bookingListInclude = {
  project: {
    select: {
      id: true,
      ref: true,
      title: true,
      status: true,
      city: { select: placeSelect },
      area: { select: placeSelect },
      categories: { select: { category: { select: categorySelect } } },
    },
  },
  customer: { select: { name: true } },
  professional: { select: proSummarySelect },
  milestones: { select: { id: true, sequence: true, status: true, amount: true, title: true }, orderBy: { sequence: 'asc' } },
  _count: { select: { reviews: true } },
} satisfies Prisma.BookingInclude;
export type BookingListRow = Prisma.BookingGetPayload<{ include: typeof bookingListInclude }>;

export interface BookingListItemDTO {
  id: string;
  ref: string;
  status: BookingStatus;
  statusLabel: string;
  project: { id: string; ref: string; title: string; status: ProjectStatus; city: PlaceRefDTO | null; area: PlaceRefDTO | null; categories: CategoryRefDTO[] };
  professional: ProfessionalSummaryDTO;
  customerFirstName: string;
  totalAmount: number;
  paidAmount: number;
  paymentPlan: PaymentPlan;
  isRecurring: boolean;
  scheduledStart: string | null;
  scheduledEnd: string | null;
  nextMilestone: { id: string; sequence: number; title: string; amount: number; status: MilestoneStatus; statusLabel: string } | null;
  nextAction: NextActionDTO | null;
  createdAt: string;
  updatedAt: string;
}

export function toBookingListItem(row: BookingListRow, viewer: 'CUSTOMER' | 'STAFF'): BookingListItemDTO {
  const next = row.milestones.find((m) => m.status !== 'APPROVED') ?? null;
  return {
    id: row.id,
    ref: row.ref,
    status: row.status,
    statusLabel: BOOKING_STATUS_LABELS[row.status],
    project: {
      id: row.project.id,
      ref: row.project.ref,
      title: row.project.title,
      status: row.project.status,
      city: toPlace(row.project.city),
      area: toPlace(row.project.area),
      categories: row.project.categories.map((c) => c.category),
    },
    professional: toProSummary(row.professional),
    customerFirstName: firstName(row.customer.name),
    totalAmount: row.totalAmount,
    paidAmount: paidAmountOf(row.milestones),
    paymentPlan: row.paymentPlan,
    isRecurring: row.isRecurring,
    scheduledStart: iso(row.scheduledStart),
    scheduledEnd: iso(row.scheduledEnd),
    nextMilestone: next
      ? { id: next.id, sequence: next.sequence, title: next.title, amount: next.amount, status: next.status, statusLabel: MILESTONE_STATUS_LABELS[next.status] }
      : null,
    nextAction:
      viewer === 'CUSTOMER'
        ? customerNextAction({ id: row.project.id, status: row.project.status, noMatches: false, invitedCount: 0, activeQuotationCount: 0, booking: row })
        : professionalNextAction(row),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Staff-facing "what's next" for a house job (admin app). */
export function professionalNextAction(row: { id: string; status: BookingStatus; milestones: Array<MilestoneLike> }): NextActionDTO | null {
  const route = `/admin/jobs/${row.id}`;
  switch (row.status) {
    case 'AWAITING_PAYMENT':
      return { code: 'AWAITING_PAYMENT', label: 'Waiting for the customer to pay', route, actionRequired: false };
    case 'CONFIRMED':
      return { code: 'SCHEDULE_JOB', label: 'Paid - schedule the work', route, actionRequired: true };
    case 'SCHEDULED':
      return { code: 'START_JOB', label: 'Start the job on the scheduled day', route, actionRequired: true };
    case 'IN_PROGRESS':
      if (row.milestones.some((m) => m.status === 'AWAITING_PAYMENT')) {
        return { code: 'AWAITING_MILESTONE_PAYMENT', label: 'Waiting for the next milestone payment', route, actionRequired: false };
      }
      return { code: 'IN_PROGRESS', label: 'Post progress or mark the job complete', route, actionRequired: true };
    case 'AWAITING_CUSTOMER_APPROVAL':
      return { code: 'AWAITING_APPROVAL', label: 'Waiting for the customer to approve', route, actionRequired: false };
    case 'DISPUTED':
      return { code: 'DISPUTE_OPEN', label: 'Dispute under review by Poday Wala support', route, actionRequired: false };
    case 'REFUND_PENDING':
      return { code: 'REFUND_PENDING', label: 'Cancelled - refund in progress', route, actionRequired: false };
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------------
// Leads (professional)
// ---------------------------------------------------------------------------------------------------

export const leadProjectSelect = {
  id: true,
  ref: true,
  title: true,
  description: true,
  status: true,
  source: true,
  propertyType: true,
  plotSize: true,
  areaSqft: true,
  dimensions: true,
  budgetMin: true,
  budgetMax: true,
  preferredStartDate: true,
  siteVisitRequested: true,
  isCorporate: true,
  corporateInfo: true,
  materialsList: true,
  addressText: true,
  lat: true,
  lng: true,
  submittedAt: true,
  createdAt: true,
  updatedAt: true,
  aiDesignId: true,
  customerId: true,
  customer: { select: { name: true } },
  city: { select: placeSelect },
  area: { select: placeSelect },
  categories: { select: { category: { select: categorySelect } } },
  services: { select: { service: { select: serviceSelect } } },
  _count: { select: { photos: true } },
} satisfies Prisma.ProjectSelect;
export type LeadProjectRow = Prisma.ProjectGetPayload<{ select: typeof leadProjectSelect }>;

export interface LeadSummaryDTO {
  projectId: string;
  inviteId: string;
  inviteStatus: string;
  inviteStatusLabel: string;
  matchedReason: string | null;
  invitedAt: string;
  viewedAt: string | null;
  /** The project still accepts quotations. */
  isOpen: boolean;
  project: {
    ref: string;
    title: string;
    status: ProjectStatus;
    categories: CategoryRefDTO[];
    services: ServiceRefDTO[];
    city: PlaceRefDTO | null;
    area: PlaceRefDTO | null;
    propertyType: string;
    plotSize: string | null;
    areaSqft: number | null;
    budgetMin: number | null;
    budgetMax: number | null;
    preferredStartDate: string | null;
    siteVisitRequested: boolean;
    isCorporate: boolean;
    postedAt: string | null;
    photoCount: number;
    hasAiDesign: boolean;
    customerFirstName: string;
  };
  myQuotation: { id: string; ref: string; status: QuotationStatus; statusLabel: string; total: number; revision: number; validUntil: string } | null;
}

export function toLeadSummary(
  invite: { id: string; status: keyof typeof INVITE_STATUS_LABELS; matchedReason: string | null; createdAt: Date; viewedAt: Date | null },
  project: LeadProjectRow,
  myQuotation: { id: string; ref: string; status: QuotationStatus; total: number; revision: number; validUntil: Date } | null,
): LeadSummaryDTO {
  return {
    projectId: project.id,
    inviteId: invite.id,
    inviteStatus: invite.status,
    inviteStatusLabel: INVITE_STATUS_LABELS[invite.status],
    matchedReason: invite.matchedReason,
    invitedAt: invite.createdAt.toISOString(),
    viewedAt: iso(invite.viewedAt),
    isOpen: OPEN_FOR_QUOTES.includes(project.status),
    project: {
      ref: project.ref,
      title: project.title,
      status: project.status,
      categories: project.categories.map((c) => c.category),
      services: project.services.map((s) => s.service),
      city: toPlace(project.city),
      area: toPlace(project.area),
      propertyType: project.propertyType,
      plotSize: project.plotSize,
      areaSqft: project.areaSqft,
      budgetMin: project.budgetMin,
      budgetMax: project.budgetMax,
      preferredStartDate: iso(project.preferredStartDate),
      siteVisitRequested: project.siteVisitRequested,
      isCorporate: project.isCorporate,
      postedAt: iso(project.submittedAt),
      photoCount: project._count.photos,
      hasAiDesign: project.aiDesignId !== null,
      customerFirstName: firstName(project.customer.name),
    },
    myQuotation: myQuotation
      ? {
          id: myQuotation.id,
          ref: myQuotation.ref,
          status: myQuotation.status,
          statusLabel: QUOTATION_STATUS_LABELS[myQuotation.status],
          total: myQuotation.total,
          revision: myQuotation.revision,
          validUntil: myQuotation.validUntil.toISOString(),
        }
      : null,
  };
}
