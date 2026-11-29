/**
 * In-app notification inbox (list, unread counts, mark read) - OWNER: ENGAGEMENT.
 * Every query is scoped to the signed-in user (no IDOR: another user's notification is a 404).
 */
import { prisma, type NotificationCategory, type Prisma } from '../../lib/db';
import { notFound } from '../../lib/errors';
import { paginate, type Paginated } from '../../lib/http';
import { notificationSelect, toNotificationDTO, type NotificationDTO } from './dto';
import { NOTIFICATION_CATEGORIES } from './templates';

/** Unread counts of a user. */
export interface UnreadCountDTO {
  count: number;
  byCategory: Record<NotificationCategory, number>;
}

/** GET /notifications response: a page plus the current unread total (for badges). */
export type NotificationPage = Paginated<NotificationDTO> & { unreadCount: number };

export async function unreadCount(userId: string): Promise<UnreadCountDTO> {
  const rows = await prisma.notification.groupBy({ by: ['category'], where: { userId, readAt: null }, _count: { _all: true } });
  const byCategory = Object.fromEntries(NOTIFICATION_CATEGORIES.map((category) => [category, 0])) as Record<NotificationCategory, number>;
  let count = 0;
  for (const row of rows) {
    byCategory[row.category] = row._count._all;
    count += row._count._all;
  }
  return { count, byCategory };
}

export async function listNotifications(
  userId: string,
  query: { page: number; pageSize: number; unreadOnly?: boolean; category?: NotificationCategory },
): Promise<NotificationPage> {
  const where: Prisma.NotificationWhereInput = {
    userId,
    ...(query.unreadOnly ? { readAt: null } : {}),
    ...(query.category ? { category: query.category } : {}),
  };
  const [page, unread] = await Promise.all([
    paginate(
      query,
      (args) => prisma.notification.findMany({ where, select: notificationSelect, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...args }),
      () => prisma.notification.count({ where }),
      toNotificationDTO,
    ),
    prisma.notification.count({ where: { userId, readAt: null } }),
  ]);
  return { ...page, unreadCount: unread };
}

/** Marks one notification read (idempotent: the first readAt is kept). 404 when it is not the user's. */
export async function markRead(userId: string, notificationId: string): Promise<NotificationDTO> {
  await prisma.notification.updateMany({ where: { id: notificationId, userId, readAt: null }, data: { readAt: new Date() } });
  const row = await prisma.notification.findFirst({ where: { id: notificationId, userId }, select: notificationSelect });
  if (!row) throw notFound('This notification no longer exists.');
  return toNotificationDTO(row);
}

/** Marks every unread notification (optionally of one category) read. */
export async function markAllRead(userId: string, category?: NotificationCategory): Promise<{ updated: number; unreadCount: number }> {
  const result = await prisma.notification.updateMany({
    where: { userId, readAt: null, ...(category ? { category } : {}) },
    data: { readAt: new Date() },
  });
  const remaining = await prisma.notification.count({ where: { userId, readAt: null } });
  return { updated: result.count, unreadCount: remaining };
}
