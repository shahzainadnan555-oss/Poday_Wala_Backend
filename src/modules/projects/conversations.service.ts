/**
 * Projects - project chat between a customer and the Poday Wala team. OWNER: WS2.
 *
 * SINGLE-VENDOR: a conversation is (projectId, customerId, professionalId = house team). The customer sees
 * "Poday Wala team"; staff with PROJECTS (or FIELD_TEAM assigned to the project's booking) read and reply
 * as themselves (senderUserId = staff) through /api/v1/admin/conversations. Each message carries
 * `senderLabel` ("You" / "Poday Wala · Ayesha" / the customer's first name). Messages are scanned for
 * off-platform payment requests (ARCHITECTURE.md §2 rule 2: 100% cashless - nothing is blocked, everyone is
 * warned); contact sharing is no longer flagged (talking to the company itself is fine).
 */
import { isUniqueViolation, prisma, type Prisma } from '../../lib/db';
import { conflict, forbidden, notFound } from '../../lib/errors';
import { getHouse } from '../../lib/house';
import { paginate, type Paginated } from '../../lib/http';
import { assertMediaListOwnedBy, mediaUrl } from '../media/service';
import { mediaSelect, proSummarySelect, toProSummary, type ProfessionalSummaryDTO } from './dto';
import { isAssignedToBooking, managesAllJobs, teamMemberIdsOf, type StaffActor } from './house-team';
import { firstName, hasRecentUnreadMessageNotice, notifyHouseStaff, sendNotice } from './notifications';

// ---------------------------------------------------------------------------------------------------
// Safety
// ---------------------------------------------------------------------------------------------------

/** Safety flag codes stored on Message.safetyFlag. */
export type SafetyFlag = 'OFF_PLATFORM_PAYMENT' | 'CONTACT_SHARING';

/** Notices per flag (CONTACT_SHARING is legacy: old rows may carry it, new messages never do). */
export const SAFETY_NOTICES: Record<SafetyFlag, string> = {
  OFF_PLATFORM_PAYMENT:
    'Payments outside Poday Wala are not allowed. Always pay through the app (JazzCash, Easypaisa, Raast or card) so your payment is recorded and protected. Never pay in cash.',
  CONTACT_SHARING: 'Keep payments in the Poday Wala app.',
};

/** Shown in every conversation header. */
export const CHAT_SAFETY_REMINDER = 'Poday Wala is 100% cashless. Never pay in cash or outside the app.';

const OFF_PLATFORM_PATTERNS: readonly RegExp[] = [
  /\bcash\b/i,
  /\bna+q+a?d\b/i,
  /\bnaqdi\b/i,
  /\bnakad\b/i,
  /\bcod\b/i,
  /\bpay(?:ment)?\s+(?:me\s+|you\s+)?(?:directly|direct|offline|in\s+person|by\s+hand|personally)\b/i,
  /\b(?:outside|off|without)\s+(?:the\s+)?(?:app|poday\s*wala|platform)\b/i,
  /\b(?:bank|account)\s*(?:transfer|number|no\.?|details|title)\b/i,
  /\biban\b/i,
  /\b(?:send|transfer|bhej\w*)\s+(?:the\s+|me\s+)?(?:money|payment|paise|paisay|pese|raqam|amount|advance)\b/i,
  /\b(?:jazz\s*cash|easy\s*paisa)\s*(?:number|no\.?|account|acc)\b/i,
  /\bhaath\s+(?:mein|me|main)\b/i,
];
/** Detects messages that ask to pay outside the app. */
export function detectSafetyFlag(body: string): SafetyFlag | null {
  return OFF_PLATFORM_PATTERNS.some((pattern) => pattern.test(body)) ? 'OFF_PLATFORM_PAYMENT' : null;
}

// ---------------------------------------------------------------------------------------------------
// Viewers
// ---------------------------------------------------------------------------------------------------

/** Who is reading: the project's customer, or a Poday Wala staff member (house conversations only). */
export type ChatViewer = { kind: 'CUSTOMER'; userId: string } | { kind: 'STAFF'; staff: StaffActor };

const viewerId = (viewer: ChatViewer): string => (viewer.kind === 'CUSTOMER' ? viewer.userId : viewer.staff.id);

// ---------------------------------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------------------------------

const conversationInclude = {
  project: { select: { id: true, ref: true, title: true, status: true, booking: { select: { id: true, ref: true, status: true } } } },
  customer: { select: { id: true, name: true, avatarMedia: { select: mediaSelect } } },
  professional: { select: proSummarySelect },
  messages: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1, select: { id: true, body: true, senderUserId: true, attachmentMediaIds: true, createdAt: true, safetyFlag: true } },
} satisfies Prisma.ConversationInclude;

type ConversationRow = Prisma.ConversationGetPayload<{ include: typeof conversationInclude }>;

export interface ConversationDTO {
  id: string;
  projectId: string;
  project: { id: string; ref: string; title: string; status: string };
  booking: { id: string; ref: string; status: string } | null;
  myRole: 'CUSTOMER' | 'STAFF';
  customer: { id: string; firstName: string; avatarUrl: string | null };
  /** The counterpart shown to the customer: "Poday Wala team". */
  team: { name: string; logoUrl: string | null };
  /** Compatibility (the house team summary) - show `team` instead. */
  professional: ProfessionalSummaryDTO;
  lastMessage: { id: string; preview: string; senderIsMe: boolean; senderLabel: string; hasAttachments: boolean; createdAt: string; safetyFlag: SafetyFlag | null } | null;
  unreadCount: number;
  lastMessageAt: string | null;
  canSend: boolean;
  readOnlyReason: string | null;
  safetyReminder: string;
  createdAt: string;
}

export interface MessageDTO {
  id: string;
  conversationId: string;
  senderUserId: string;
  isMine: boolean;
  /** "You", "Poday Wala · Ayesha" (staff) or the customer's first name. */
  senderLabel: string;
  senderIsStaff: boolean;
  body: string;
  attachments: Array<{ id: string; url: string; width: number; height: number; mimeType: string }>;
  readAt: string | null;
  createdAt: string;
  /** Server-side safety warning (shown with the message to both participants). */
  safety: { flag: SafetyFlag; notice: string } | null;
}

function sendState(project: { status: string }): { canSend: boolean; readOnlyReason: string | null } {
  if (project.status === 'CANCELLED' || project.status === 'REFUNDED') return { canSend: false, readOnlyReason: 'This project was cancelled.' };
  return { canSend: true, readOnlyReason: null };
}

/** Names of message senders, for labels. */
async function senderNames(ids: readonly string[]): Promise<Map<string, string | null>> {
  if (ids.length === 0) return new Map();
  const users = await prisma.user.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, name: true } });
  return new Map(users.map((u) => [u.id, u.name]));
}

function labelFor(senderUserId: string, customerId: string, viewerUserId: string, names: Map<string, string | null>): string {
  if (senderUserId === viewerUserId) return 'You';
  if (senderUserId === customerId) return firstName(names.get(senderUserId) ?? null);
  return `Poday Wala · ${firstName(names.get(senderUserId) ?? null, 'Team')}`;
}

/** Unread = messages from the other side (customer ↔ staff) not read yet. */
function unreadWhere(viewer: ChatViewer, customerId: string): Prisma.MessageWhereInput {
  return viewer.kind === 'CUSTOMER' ? { senderUserId: { not: customerId }, readAt: null } : { senderUserId: customerId, readAt: null };
}

async function toConversationDTO(row: ConversationRow, viewer: ChatViewer): Promise<ConversationDTO> {
  const me = viewerId(viewer);
  const last = row.messages[0];
  const names = await senderNames(last ? [last.senderUserId] : []);
  const unreadCount = await prisma.message.count({ where: { conversationId: row.id, ...unreadWhere(viewer, row.customerId) } });
  const state = sendState(row.project);
  const pro = toProSummary(row.professional);
  return {
    id: row.id,
    projectId: row.projectId,
    project: { id: row.project.id, ref: row.project.ref, title: row.project.title, status: row.project.status },
    booking: row.project.booking,
    myRole: viewer.kind,
    customer: { id: row.customer.id, firstName: firstName(row.customer.name), avatarUrl: row.customer.avatarMedia ? mediaUrl(row.customer.avatarMedia) : null },
    team: { name: 'Poday Wala team', logoUrl: pro.avatarUrl ?? null },
    professional: pro,
    lastMessage: last
      ? {
          id: last.id,
          preview: last.body.length > 140 ? `${last.body.slice(0, 139)}…` : last.body,
          senderIsMe: last.senderUserId === me,
          senderLabel: labelFor(last.senderUserId, row.customerId, me, names),
          hasAttachments: last.attachmentMediaIds.length > 0,
          createdAt: last.createdAt.toISOString(),
          safetyFlag: (last.safetyFlag as SafetyFlag | null) ?? null,
        }
      : null,
    unreadCount,
    lastMessageAt: row.lastMessageAt?.toISOString() ?? null,
    canSend: state.canSend,
    readOnlyReason: state.readOnlyReason,
    safetyReminder: CHAT_SAFETY_REMINDER,
    createdAt: row.createdAt.toISOString(),
  };
}

async function toMessageDTOs(
  messages: Array<{ id: string; conversationId: string; senderUserId: string; body: string; attachmentMediaIds: string[]; readAt: Date | null; createdAt: Date; safetyFlag: string | null }>,
  viewerUserId: string,
  customerId: string,
): Promise<MessageDTO[]> {
  const mediaIds = [...new Set(messages.flatMap((m) => m.attachmentMediaIds))];
  const media = mediaIds.length ? await prisma.mediaAsset.findMany({ where: { id: { in: mediaIds } }, select: mediaSelect }) : [];
  const byId = new Map(media.map((m) => [m.id, m]));
  const names = await senderNames(messages.map((m) => m.senderUserId));
  return messages.map((m) => {
    const flag = (m.safetyFlag as SafetyFlag | null) ?? null;
    return {
      id: m.id,
      conversationId: m.conversationId,
      senderUserId: m.senderUserId,
      isMine: m.senderUserId === viewerUserId,
      senderLabel: labelFor(m.senderUserId, customerId, viewerUserId, names),
      senderIsStaff: m.senderUserId !== customerId,
      body: m.body,
      attachments: m.attachmentMediaIds
        .map((id) => byId.get(id))
        .filter((item): item is NonNullable<typeof item> => item !== undefined)
        .map((item) => ({ id: item.id, url: mediaUrl(item), width: item.width, height: item.height, mimeType: item.mimeType })),
      readAt: m.readAt?.toISOString() ?? null,
      createdAt: m.createdAt.toISOString(),
      safety: flag && SAFETY_NOTICES[flag] ? { flag, notice: SAFETY_NOTICES[flag] } : null,
    };
  });
}

// ---------------------------------------------------------------------------------------------------
// Access
// ---------------------------------------------------------------------------------------------------

/** Conversation filter for a viewer (customer: own; staff: house conversations, FIELD_TEAM only assigned jobs). */
async function viewerWhere(viewer: ChatViewer): Promise<Prisma.ConversationWhereInput> {
  if (viewer.kind === 'CUSTOMER') return { customerId: viewer.userId };
  const house = await getHouse();
  if (managesAllJobs(viewer.staff)) return { professionalId: house.teamProfileId };
  if (viewer.staff.adminPermissions.includes('FIELD_TEAM')) {
    const memberIds = await teamMemberIdsOf(viewer.staff.id);
    return { professionalId: house.teamProfileId, project: { booking: { assignments: { some: { teamMemberId: { in: memberIds } } } } } };
  }
  throw forbidden("You don't have permission to do that.", { requiredPermissions: ['PROJECTS', 'FIELD_TEAM'] });
}

/** The conversation if the viewer may see it, else 404. */
async function requireParticipant(viewer: ChatViewer, conversationId: string) {
  const conversation = await prisma.conversation.findFirst({ where: { id: conversationId, ...(await viewerWhere(viewer)) }, include: conversationInclude });
  if (!conversation) throw notFound('Conversation not found.');
  return conversation;
}

const asCustomer = (userId: string): ChatViewer => ({ kind: 'CUSTOMER', userId });

// ---------------------------------------------------------------------------------------------------
// Operations (viewer-generic; customer routes pass the customer, admin routes pass the staff member)
// ---------------------------------------------------------------------------------------------------

/** Conversation ids with messages from the other side that the viewer has not read. */
async function conversationIdsWithUnread(viewer: ChatViewer): Promise<string[]> {
  const rows =
    viewer.kind === 'STAFF'
      ? await prisma.$queryRaw<Array<{ id: string }>>`SELECT DISTINCT m."conversationId" AS id FROM "Message" m JOIN "Conversation" c ON c.id = m."conversationId" WHERE m."readAt" IS NULL AND m."senderUserId" = c."customerId"`
      : await prisma.$queryRaw<Array<{ id: string }>>`SELECT DISTINCT m."conversationId" AS id FROM "Message" m JOIN "Conversation" c ON c.id = m."conversationId" WHERE m."readAt" IS NULL AND m."senderUserId" <> c."customerId" AND c."customerId" = ${viewer.userId}::uuid`;
  return rows.map((r) => r.id);
}

/** Lists conversations visible to the viewer (newest activity first). */
export async function listConversationsFor(
  viewer: ChatViewer,
  query: { page: number; pageSize: number; projectId?: string | undefined; unread?: boolean | undefined },
): Promise<Paginated<ConversationDTO>> {
  const base = await viewerWhere(viewer);
  const unreadIds = query.unread ? await conversationIdsWithUnread(viewer) : null;
  const where: Prisma.ConversationWhereInput = {
    AND: [base, ...(query.projectId ? [{ projectId: query.projectId }] : []), ...(unreadIds ? [{ id: { in: unreadIds } }] : [])],
  };
  return paginate(
    query,
    (args) => prisma.conversation.findMany({ where, include: conversationInclude, orderBy: [{ lastMessageAt: { sort: 'desc', nulls: 'last' } }, { updatedAt: 'desc' }, { id: 'desc' }], ...args }),
    () => prisma.conversation.count({ where }),
    (row) => toConversationDTO(row, viewer),
  );
}

/** One conversation for the viewer. */
export async function getConversationFor(viewer: ChatViewer, conversationId: string): Promise<ConversationDTO> {
  return toConversationDTO(await requireParticipant(viewer, conversationId), viewer);
}

/** Messages (ascending) for the viewer; `after` = newer than (polling), `before` = older than (history). */
export async function listMessagesFor(
  viewer: ChatViewer,
  conversationId: string,
  query: { after?: string | undefined; before?: string | undefined; limit: number },
): Promise<{ items: MessageDTO[]; hasMore: boolean }> {
  const conversation = await requireParticipant(viewer, conversationId);
  const me = viewerId(viewer);
  const select = { id: true, conversationId: true, senderUserId: true, body: true, attachmentMediaIds: true, readAt: true, createdAt: true, safetyFlag: true } as const;
  const cursorId = query.after ?? query.before;
  const cursor = cursorId ? await prisma.message.findFirst({ where: { id: cursorId, conversationId }, select: { id: true, createdAt: true } }) : null;
  if (cursorId && !cursor) throw notFound('Message not found.');
  if (query.after && cursor) {
    const rows = await prisma.message.findMany({
      where: { conversationId, OR: [{ createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } }] },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: query.limit + 1,
      select,
    });
    return { items: await toMessageDTOs(rows.slice(0, query.limit), me, conversation.customerId), hasMore: rows.length > query.limit };
  }
  const rows = await prisma.message.findMany({
    where: { conversationId, ...(cursor ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] } : {}) },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: query.limit + 1,
    select,
  });
  return { items: await toMessageDTOs(rows.slice(0, query.limit).reverse(), me, conversation.customerId), hasMore: rows.length > query.limit };
}

/** Sends a message as the viewer (attachments: CHAT_ATTACHMENT uploaded by the sender). */
export async function sendMessageAs(viewer: ChatViewer, conversationId: string, input: { body: string; attachmentMediaIds: string[] }): Promise<MessageDTO> {
  const conversation = await requireParticipant(viewer, conversationId);
  const me = viewerId(viewer);
  const state = sendState(conversation.project);
  if (!state.canSend) throw conflict(state.readOnlyReason ?? 'You can no longer send messages in this conversation.');
  await assertMediaListOwnedBy(input.attachmentMediaIds, me, { kinds: ['CHAT_ATTACHMENT'], field: 'attachmentMediaIds' });
  const safetyFlag = detectSafetyFlag(input.body);
  const now = new Date();
  const message = await prisma.$transaction(async (tx) => {
    const created = await tx.message.create({
      data: { conversationId, senderUserId: me, body: input.body, attachmentMediaIds: input.attachmentMediaIds, safetyFlag },
      select: { id: true, conversationId: true, senderUserId: true, body: true, attachmentMediaIds: true, readAt: true, createdAt: true, safetyFlag: true },
    });
    await tx.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: now } });
    return created;
  });

  const preview = input.body ? (input.body.length > 120 ? `${input.body.slice(0, 119)}…` : input.body) : 'Sent a photo';
  if (viewer.kind === 'CUSTOMER') {
    await notifyHouseStaff(
      {
        type: 'NEW_MESSAGE',
        title: `New message from ${firstName(conversation.customer.name)}`,
        body: `${conversation.project.ref} ${conversation.project.title}: ${preview}`,
        route: `/admin/messages/${conversationId}`,
        data: { conversationId, projectId: conversation.projectId },
      },
      { projectId: conversation.projectId, ...(conversation.project.booking ? { bookingId: conversation.project.booking.id } : {}) },
    );
  } else if (!(await hasRecentUnreadMessageNotice(conversation.customerId, conversationId))) {
    await sendNotice(conversation.customerId, {
      type: 'NEW_MESSAGE',
      title: 'New message from Poday Wala',
      body: `${conversation.project.title}: ${preview}`,
      route: `/chat/${conversationId}`,
      data: { conversationId, projectId: conversation.projectId },
    });
  }
  const [dto] = await toMessageDTOs([message], me, conversation.customerId);
  if (!dto) throw new Error('Message could not be mapped');
  return dto;
}

/** Marks the other side's messages as read (customer: staff messages; staff: the customer's messages). */
export async function markConversationReadFor(viewer: ChatViewer, conversationId: string): Promise<{ readCount: number }> {
  const conversation = await requireParticipant(viewer, conversationId);
  const result = await prisma.message.updateMany({ where: { conversationId, ...unreadWhere(viewer, conversation.customerId) }, data: { readAt: new Date() } });
  return { readCount: result.count };
}

/** True when the staff member may see the conversation of this booking (used by FIELD_TEAM checks). */
export async function staffCanSeeBookingChat(staff: StaffActor, bookingId: string): Promise<boolean> {
  return managesAllJobs(staff) || isAssignedToBooking(staff.id, bookingId);
}

// ---- customer API (routes.ts)

/** GET /conversations?projectId= (the customer's own). */
export async function listConversations(userId: string, query: { page: number; pageSize: number; projectId?: string | undefined }): Promise<Paginated<ConversationDTO>> {
  return listConversationsFor(asCustomer(userId), query);
}

/** GET /conversations/:id. */
export async function getConversation(userId: string, conversationId: string): Promise<ConversationDTO> {
  return getConversationFor(asCustomer(userId), conversationId);
}

/**
 * POST /conversations { projectId, professionalId? } - the project's customer opens the chat with the
 * Poday Wala team (professionalId defaults to the house team; a legacy professional only when a
 * conversation already exists). Returns the existing conversation when there is one (`created: false`).
 */
export async function openConversation(userId: string, input: { projectId: string; professionalId?: string | undefined }): Promise<{ conversation: ConversationDTO; created: boolean }> {
  const project = await prisma.project.findUnique({ where: { id: input.projectId }, select: { id: true, customerId: true, status: true } });
  if (!project || project.status === 'DRAFT' || project.customerId !== userId) throw notFound('Project not found.');
  const house = await getHouse();
  const professionalId = input.professionalId ?? house.teamProfileId;
  const key = { projectId: input.projectId, customerId: project.customerId, professionalId };
  const existing = await prisma.conversation.findUnique({ where: { projectId_customerId_professionalId: key }, select: { id: true } });
  if (existing) return { conversation: await getConversation(userId, existing.id), created: false };
  if (professionalId !== house.teamProfileId) throw conflict('Message the Poday Wala team about this project.');
  let id: string;
  try {
    id = (await prisma.conversation.create({ data: key, select: { id: true } })).id;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    id = (await prisma.conversation.findUniqueOrThrow({ where: { projectId_customerId_professionalId: key }, select: { id: true } })).id;
    return { conversation: await getConversation(userId, id), created: false };
  }
  return { conversation: await getConversation(userId, id), created: true };
}

/** GET /conversations/:id/messages. */
export async function listMessages(userId: string, conversationId: string, query: { after?: string | undefined; before?: string | undefined; limit: number }) {
  return listMessagesFor(asCustomer(userId), conversationId, query);
}

/** POST /conversations/:id/messages. */
export async function sendMessage(userId: string, conversationId: string, input: { body: string; attachmentMediaIds: string[] }): Promise<MessageDTO> {
  return sendMessageAs(asCustomer(userId), conversationId, input);
}

/** POST /conversations/:id/read. */
export async function markConversationRead(userId: string, conversationId: string): Promise<{ readCount: number }> {
  return markConversationReadFor(asCustomer(userId), conversationId);
}
