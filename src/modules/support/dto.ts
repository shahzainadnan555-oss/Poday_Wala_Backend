/**
 * Support - DTO mappers. OWNER: PROJECTS. Internal admin notes (isInternal) are never returned to users.
 */
import type { ComplaintStatus, ComplaintType, Prisma, ResolutionType } from '../../lib/db';
import { maskPhone } from '../../lib/phone';
import { mediaUrl } from '../media/service';
import { COMPLAINT_CATEGORIES } from './schemas';

export const COMPLAINT_STATUS_LABELS: Record<ComplaintStatus, string> = {
  OPEN: 'Open',
  IN_REVIEW: 'In review',
  AWAITING_USER: 'Waiting for your reply',
  RESOLVED: 'Resolved',
  REJECTED: 'Closed',
};

export const RESOLUTION_LABELS: Record<ResolutionType, string> = {
  NO_ACTION: 'No action needed',
  PARTIAL_REFUND: 'Partial refund',
  FULL_REFUND: 'Full refund',
  REWORK: 'Work to be redone',
  WARNING: 'Warning issued',
  OTHER: 'Other',
};

export const complaintInclude = {
  raisedBy: { select: { id: true, name: true } },
  againstUser: { select: { id: true, name: true } },
  project: { select: { id: true, ref: true, title: true } },
  booking: { select: { id: true, ref: true, status: true, customerId: true } },
  order: { select: { id: true, ref: true, status: true, customerId: true } },
  payment: { select: { id: true, ref: true, amount: true, status: true } },
  messages: {
    where: { isInternal: false },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, authorUserId: true, body: true, attachmentMediaIds: true, createdAt: true, author: { select: { name: true, roles: true } } },
  },
} satisfies Prisma.ComplaintInclude;
export type ComplaintRow = Prisma.ComplaintGetPayload<{ include: typeof complaintInclude }>;

export interface ComplaintSummaryDTO {
  id: string;
  ref: string;
  type: ComplaintType;
  category: string;
  categoryLabel: string;
  subject: string;
  status: ComplaintStatus;
  statusLabel: string;
  /** RAISED_BY_ME, or AGAINST_ME when the other party opened it about you. */
  myRole: 'RAISED_BY_ME' | 'AGAINST_ME';
  subjectRef: { kind: 'BOOKING' | 'ORDER' | 'PROJECT' | 'PAYMENT'; id: string; ref: string; route: string | null } | null;
  payoutHold: boolean;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export interface ComplaintMessageDTO {
  id: string;
  body: string;
  author: { isMe: boolean; role: 'YOU' | 'SUPPORT' | 'OTHER_PARTY'; name: string };
  attachments: Array<{ id: string; url: string; width: number; height: number }>;
  createdAt: string;
}

export interface ComplaintDetailDTO extends ComplaintSummaryDTO {
  description: string;
  resolution: string | null;
  resolutionType: ResolutionType | null;
  resolutionLabel: string | null;
  refundId: string | null;
  attachments: Array<{ id: string; url: string; width: number; height: number }>;
  messages: ComplaintMessageDTO[];
  canReply: boolean;
}

function subjectRef(row: ComplaintRow, viewerId: string): ComplaintSummaryDTO['subjectRef'] {
  if (row.booking) {
    // SINGLE-VENDOR: only the customer has a booking screen; staff open it from the admin app.
    const route = row.booking.customerId === viewerId ? `/booking/${row.booking.id}` : null;
    return { kind: 'BOOKING', id: row.booking.id, ref: row.booking.ref, route };
  }
  if (row.order) return { kind: 'ORDER', id: row.order.id, ref: row.order.ref, route: row.order.customerId === viewerId ? `/order/${row.order.id}` : null };
  if (row.project) return { kind: 'PROJECT', id: row.project.id, ref: row.project.ref, route: row.raisedByUserId === viewerId ? `/project/${row.project.id}` : null };
  if (row.payment) return { kind: 'PAYMENT', id: row.payment.id, ref: row.payment.ref, route: `/pay/${row.payment.id}` };
  return null;
}

export function toComplaintSummary(row: ComplaintRow, viewerId: string): ComplaintSummaryDTO {
  return {
    id: row.id,
    ref: row.ref,
    type: row.type,
    category: row.category,
    categoryLabel: COMPLAINT_CATEGORIES[row.category as keyof typeof COMPLAINT_CATEGORIES] ?? row.category,
    subject: row.subject,
    status: row.status,
    statusLabel: COMPLAINT_STATUS_LABELS[row.status],
    myRole: row.raisedByUserId === viewerId ? 'RAISED_BY_ME' : 'AGAINST_ME',
    subjectRef: subjectRef(row, viewerId),
    payoutHold: row.payoutHold,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
  };
}

export type ComplaintMediaRow = { id: string; storageKey: string; visibility: 'PUBLIC' | 'PRIVATE'; width: number; height: number };

export function toComplaintDetail(row: ComplaintRow, viewerId: string, media: ReadonlyMap<string, ComplaintMediaRow>): ComplaintDetailDTO {
  const attach = (ids: readonly string[]) =>
    ids
      .map((id) => media.get(id))
      .filter((m): m is ComplaintMediaRow => m !== undefined)
      .map((m) => ({ id: m.id, url: mediaUrl(m), width: m.width, height: m.height }));
  return {
    ...toComplaintSummary(row, viewerId),
    description: row.description,
    resolution: row.resolution,
    resolutionType: row.resolutionType,
    resolutionLabel: row.resolutionType ? RESOLUTION_LABELS[row.resolutionType] : null,
    refundId: row.refundId,
    // The opening message (the raiser's description) carries the photos attached when the case was opened.
    attachments: attach(row.messages[0]?.authorUserId === row.raisedByUserId ? row.messages[0].attachmentMediaIds : []),
    messages: row.messages.map((m) => {
      const isMe = m.authorUserId === viewerId;
      const isParty = m.authorUserId === row.raisedByUserId || m.authorUserId === row.againstUserId;
      return {
        id: m.id,
        body: m.body,
        author: {
          isMe,
          role: isMe ? 'YOU' : isParty ? 'OTHER_PARTY' : 'SUPPORT',
          name: isMe ? 'You' : isParty ? (m.author.name?.trim().split(/\s+/)[0] ?? 'User') : 'Poday Wala Support',
        },
        attachments: attach(m.attachmentMediaIds),
        createdAt: m.createdAt.toISOString(),
      };
    }),
    canReply: row.status !== 'RESOLVED' && row.status !== 'REJECTED',
  };
}

// ---------------------------------------------------------------------------------------------------
// Admin (staff) views - GET /api/v1/admin/support/complaints[/:id]. Include internal notes.
// ---------------------------------------------------------------------------------------------------

const partySelect = { id: true, name: true, email: true, phone: true, status: true } as const;

export const adminComplaintInclude = {
  raisedBy: { select: partySelect },
  againstUser: { select: partySelect },
  assignedAdmin: { select: { id: true, name: true } },
  project: { select: { id: true, ref: true, title: true } },
  booking: { select: { id: true, ref: true, status: true, customerId: true } },
  order: { select: { id: true, ref: true, status: true, customerId: true } },
  payment: { select: { id: true, ref: true, amount: true, status: true } },
  _count: { select: { messages: true } },
} satisfies Prisma.ComplaintInclude;
export type AdminComplaintRow = Prisma.ComplaintGetPayload<{ include: typeof adminComplaintInclude }>;

export const adminComplaintMessageSelect = {
  id: true,
  authorUserId: true,
  body: true,
  isInternal: true,
  attachmentMediaIds: true,
  createdAt: true,
  author: { select: { id: true, name: true, roles: true } },
} satisfies Prisma.ComplaintMessageSelect;
export type AdminComplaintMessageRow = Prisma.ComplaintMessageGetPayload<{ select: typeof adminComplaintMessageSelect }>;

type PartyRow = { id: string; name: string | null; email: string | null; phone: string | null; status: string };

/** A party of a case (masked phone, never secrets). `isHouse` = the internal Poday Wala account (shown as "Poday Wala"). */
export interface AdminComplaintPartyDTO {
  id: string;
  name: string | null;
  email: string | null;
  phoneMasked: string | null;
  status: string;
  isHouse: boolean;
}

export interface AdminComplaintSummaryDTO {
  id: string;
  ref: string;
  type: ComplaintType;
  category: string;
  categoryLabel: string;
  subject: string;
  status: ComplaintStatus;
  /** Staff-facing label ("Waiting for the customer" instead of "Waiting for your reply"). */
  statusLabel: string;
  raisedBy: AdminComplaintPartyDTO;
  against: AdminComplaintPartyDTO | null;
  assignedTo: { id: string; name: string | null } | null;
  subjectRef: { kind: 'BOOKING' | 'ORDER' | 'PROJECT' | 'PAYMENT'; id: string; ref: string; status: string | null } | null;
  /** Booking money is held while a dispute is open. */
  onHold: boolean;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

export interface AdminComplaintMessageDTO {
  id: string;
  body: string;
  isInternal: boolean;
  author: { id: string; name: string | null; role: 'CUSTOMER' | 'STAFF' | 'OTHER' };
  attachments: Array<{ id: string; url: string; width: number; height: number }>;
  createdAt: string;
}

export interface AdminComplaintDetailDTO extends AdminComplaintSummaryDTO {
  description: string;
  resolution: string | null;
  resolutionType: ResolutionType | null;
  resolutionLabel: string | null;
  refundId: string | null;
  payment: { id: string; ref: string; amount: number; status: string } | null;
  project: { id: string; ref: string; title: string } | null;
  messages: AdminComplaintMessageDTO[];
  canReply: boolean;
  canResolve: boolean;
}

const ADMIN_STATUS_LABELS: Record<ComplaintStatus, string> = { ...COMPLAINT_STATUS_LABELS, AWAITING_USER: 'Waiting for the customer' };

function toParty(row: PartyRow, houseUserId: string | null): AdminComplaintPartyDTO {
  const isHouse = row.id === houseUserId;
  return { id: row.id, name: isHouse ? 'Poday Wala' : row.name, email: isHouse ? null : row.email, phoneMasked: !isHouse && row.phone ? maskPhone(row.phone) : null, status: row.status, isHouse };
}

export function toAdminComplaintSummary(row: AdminComplaintRow, houseUserId: string | null): AdminComplaintSummaryDTO {
  let subjectRef: AdminComplaintSummaryDTO['subjectRef'] = null;
  if (row.booking) subjectRef = { kind: 'BOOKING', id: row.booking.id, ref: row.booking.ref, status: row.booking.status };
  else if (row.order) subjectRef = { kind: 'ORDER', id: row.order.id, ref: row.order.ref, status: row.order.status };
  else if (row.project) subjectRef = { kind: 'PROJECT', id: row.project.id, ref: row.project.ref, status: null };
  else if (row.payment) subjectRef = { kind: 'PAYMENT', id: row.payment.id, ref: row.payment.ref, status: row.payment.status };
  return {
    id: row.id,
    ref: row.ref,
    type: row.type,
    category: row.category,
    categoryLabel: COMPLAINT_CATEGORIES[row.category as keyof typeof COMPLAINT_CATEGORIES] ?? row.category,
    subject: row.subject,
    status: row.status,
    statusLabel: ADMIN_STATUS_LABELS[row.status],
    raisedBy: toParty(row.raisedBy, houseUserId),
    against: row.againstUser ? toParty(row.againstUser, houseUserId) : null,
    assignedTo: row.assignedAdmin ? { id: row.assignedAdmin.id, name: row.assignedAdmin.name } : null,
    subjectRef,
    onHold: row.payoutHold,
    messageCount: row._count.messages,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
  };
}

export function toAdminComplaintDetail(
  row: AdminComplaintRow,
  messages: readonly AdminComplaintMessageRow[],
  houseUserId: string | null,
  media: ReadonlyMap<string, ComplaintMediaRow>,
): AdminComplaintDetailDTO {
  const attach = (ids: readonly string[]) =>
    ids
      .map((id) => media.get(id))
      .filter((m): m is ComplaintMediaRow => m !== undefined)
      .map((m) => ({ id: m.id, url: mediaUrl(m), width: m.width, height: m.height }));
  const open = row.status !== 'RESOLVED' && row.status !== 'REJECTED';
  return {
    ...toAdminComplaintSummary(row, houseUserId),
    description: row.description,
    resolution: row.resolution,
    resolutionType: row.resolutionType,
    resolutionLabel: row.resolutionType ? RESOLUTION_LABELS[row.resolutionType] : null,
    refundId: row.refundId,
    payment: row.payment,
    project: row.project,
    messages: messages.map((m) => ({
      id: m.id,
      body: m.body,
      isInternal: m.isInternal,
      author: {
        id: m.author.id,
        name: m.author.id === houseUserId ? 'Poday Wala' : m.author.name,
        role: m.authorUserId === row.raisedByUserId || m.authorUserId === row.againstUserId ? (m.authorUserId === houseUserId ? 'STAFF' : 'CUSTOMER') : m.author.roles.includes('ADMIN') ? 'STAFF' : 'OTHER',
      },
      attachments: attach(m.attachmentMediaIds),
      createdAt: m.createdAt.toISOString(),
    })),
    canReply: open,
    canResolve: open,
  };
}
