/**
 * Projects - notification helpers (in-app + push through the ENGAGEMENT notifications service).
 * OWNER: WS2. Call these AFTER the transaction commits; they never throw.
 *
 * Every notification carries `data.route` (an app route from ARCHITECTURE.md §8) plus ids.
 *
 * SINGLE-VENDOR (docs/SINGLE_VENDOR_PLAN.md §1.9 / §3.2): a notice addressed to the hidden house user (the
 * owner of the house team profile) is delivered to Poday Wala staff instead - every active admin with
 * PROJECTS (+ SUPER_ADMIN), the project's assigned staff member and the FIELD_TEAM logins assigned to the
 * booking - with the route rewritten to the admin app (/pro/lead/:id → /admin/requests/:id, /pro/job/:id →
 * /admin/jobs/:id, /chat/:id → /admin/messages/:id). Use {@link notifyHouseStaff} to address staff directly.
 */
import { prisma, type AdminPermission, type NotificationCategory } from '../../lib/db';
import { findHouseUserId } from '../../lib/house';
import { logger } from '../../lib/logger';
import { notify, notifyMany } from '../notifications/service';

/** Notification type strings used by PROJECTS (UPPER_SNAKE_CASE). */
export type ProjectNotificationType =
  | 'SERVICE_REQUEST_RECEIVED'
  | 'NEW_SERVICE_REQUEST'
  | 'SITE_VISIT_SCHEDULED'
  | 'TEAM_ASSIGNED'
  | 'JOB_ASSIGNED'
  | 'REQUEST_DECLINED'
  | 'REQUEST_ASSIGNED'
  | 'PROJECT_CANCELLED'
  | 'QUOTATION_RECEIVED'
  | 'QUOTATION_REVISED'
  | 'QUOTATION_WITHDRAWN'
  | 'QUOTATION_ACCEPTED'
  | 'QUOTATION_REJECTED'
  | 'QUOTATION_EXPIRED'
  | 'BOOKING_PAYMENT_RECEIVED'
  | 'BOOKING_SCHEDULED'
  | 'JOB_STARTED'
  | 'PROGRESS_UPDATE'
  | 'MILESTONE_SUBMITTED'
  | 'MILESTONE_APPROVED'
  | 'MILESTONE_PAYMENT_DUE'
  | 'JOB_COMPLETED'
  | 'COMPLETION_APPROVED'
  | 'CHANGES_REQUESTED'
  | 'REVIEW_PROMPT'
  | 'BOOKING_CANCELLED'
  | 'REFUND_REQUIRED'
  | 'PAYMENT_NEEDS_REFUND'
  | 'APPROVAL_REMINDER'
  | 'APPROVAL_OVERDUE'
  | 'RECURRING_CYCLE_DUE'
  | 'RECURRING_STOPPED'
  | 'NEW_MESSAGE'
  | 'DISPUTE_OPENED'
  | 'COMPLAINT_CREATED'
  | 'COMPLAINT_REPLY'
  | 'COMPLAINT_RESOLVED';

/** One notification. */
export interface ProjectNotice {
  type: ProjectNotificationType;
  title: string;
  body: string;
  route: string;
  data?: Record<string, unknown>;
  category?: NotificationCategory;
}

/** Rewrites a professional-app route to the admin app (house fan-out). */
export function staffRoute(route: string): string {
  return route
    .replace(/^\/pro\/lead\/([^/?#]+)/, '/admin/requests/$1')
    .replace(/^\/pro\/job\/([^/?#]+)/, '/admin/jobs/$1')
    .replace(/^\/chat\/([^/?#]+)/, '/admin/messages/$1')
    .replace(/^\/(pro\/earnings|supplier\/sales)$/, '/admin/payments');
}

/** The house user id (null when the house records do not exist yet; uses src/lib/house.ts caching). */
async function houseUserId(): Promise<string | null> {
  try {
    return await findHouseUserId();
  } catch (error) {
    logger.warn({ err: error }, 'Could not resolve the house user');
    return null;
  }
}

/**
 * Staff recipients for a project / booking notice: active admins with `permissions` (+ SUPER_ADMIN), the
 * project's assigned staff member and the staff logins of the booking's team (JobAssignment → TeamMember.userId).
 */
export async function houseStaffRecipients(options: { projectId?: string | null; bookingId?: string | null; permissions?: readonly AdminPermission[] }): Promise<string[]> {
  const ids = new Set(await adminUserIds(options.permissions ?? ['PROJECTS']));
  try {
    let projectId = options.projectId ?? null;
    if (options.bookingId) {
      const booking = await prisma.booking.findUnique({
        where: { id: options.bookingId },
        select: { projectId: true, assignments: { select: { teamMember: { select: { userId: true, active: true } } } } },
      });
      if (booking) {
        projectId = projectId ?? booking.projectId;
        for (const a of booking.assignments) if (a.teamMember.userId && a.teamMember.active) ids.add(a.teamMember.userId);
      }
    }
    if (projectId) {
      const project = await prisma.project.findUnique({ where: { id: projectId }, select: { assignedStaffUserId: true } });
      if (project?.assignedStaffUserId) ids.add(project.assignedStaffUserId);
    }
    if (ids.size > 0) {
      const active = await prisma.user.findMany({ where: { id: { in: [...ids] }, status: 'ACTIVE', roles: { has: 'ADMIN' } }, select: { id: true } });
      return active.map((u) => u.id);
    }
  } catch (error) {
    logger.error({ err: error }, 'Could not load staff recipients');
  }
  return [...ids];
}

/** Notifies Poday Wala staff about a project / booking (route should be an /admin/... route; never throws). */
export async function notifyHouseStaff(notice: ProjectNotice, options: { projectId?: string | null; bookingId?: string | null; permissions?: readonly AdminPermission[] } = {}): Promise<void> {
  const projectId = options.projectId ?? (typeof notice.data?.projectId === 'string' ? notice.data.projectId : null);
  const bookingId = options.bookingId ?? (typeof notice.data?.bookingId === 'string' ? notice.data.bookingId : null);
  const recipients = await houseStaffRecipients({ projectId, bookingId, ...(options.permissions ? { permissions: options.permissions } : {}) });
  await sendNoticeManyDirect(recipients, { ...notice, route: staffRoute(notice.route) });
}

async function sendNoticeManyDirect(userIds: readonly string[], notice: ProjectNotice): Promise<void> {
  if (userIds.length === 0) return;
  await notifyMany(userIds, {
    type: notice.type,
    title: notice.title,
    body: notice.body,
    data: { route: notice.route, ...notice.data },
    category: notice.category ?? 'PROJECTS',
  });
}

/** Sends one notification (never throws). A notice to the house user goes to staff ({@link notifyHouseStaff}). */
export async function sendNotice(userId: string, notice: ProjectNotice): Promise<void> {
  if (userId === (await houseUserId())) {
    await notifyHouseStaff(notice);
    return;
  }
  await notify({
    userId,
    type: notice.type,
    title: notice.title,
    body: notice.body,
    data: { route: notice.route, ...notice.data },
    category: notice.category ?? 'PROJECTS',
  });
}

/** Sends the same notification to several users (never throws). */
export async function sendNoticeMany(userIds: readonly string[], notice: ProjectNotice): Promise<void> {
  if (userIds.length === 0) return;
  const house = await houseUserId();
  if (house && userIds.includes(house)) await notifyHouseStaff(notice);
  await sendNoticeManyDirect(
    userIds.filter((id) => id !== house),
    notice,
  );
}

/** Active admins holding `permission` (SUPER_ADMIN always included). */
export async function adminUserIds(permissions: readonly AdminPermission[]): Promise<string[]> {
  try {
    const rows = await prisma.user.findMany({
      where: {
        status: 'ACTIVE',
        roles: { has: 'ADMIN' },
        adminPermissions: { hasSome: ['SUPER_ADMIN', ...permissions] },
      },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  } catch (error) {
    logger.error({ err: error }, 'Could not load admin recipients');
    return [];
  }
}

/** Notifies every admin with one of `permissions` (never throws). */
export async function notifyAdmins(permissions: readonly AdminPermission[], notice: ProjectNotice): Promise<void> {
  await sendNoticeMany(await adminUserIds(permissions), notice);
}

/** Collapses chat notifications: true when the user already has an unread NEW_MESSAGE for this conversation from the last 15 minutes. */
export async function hasRecentUnreadMessageNotice(userId: string, conversationId: string): Promise<boolean> {
  try {
    const recent = await prisma.notification.findFirst({
      where: {
        userId,
        type: 'NEW_MESSAGE',
        readAt: null,
        createdAt: { gte: new Date(Date.now() - 15 * 60_000) },
        data: { path: ['conversationId'], equals: conversationId },
      },
      select: { id: true },
    });
    return recent !== null;
  } catch (error) {
    logger.warn({ err: error }, 'Could not check recent chat notifications');
    return false;
  }
}

/** First name for privacy-friendly display ("Ayesha Khan" → "Ayesha"). */
export function firstName(name: string | null | undefined, fallback = 'Customer'): string {
  const first = name?.trim().split(/\s+/)[0];
  return first && first.length > 0 ? first : fallback;
}
