/**
 * Notification DTOs - OWNER: ENGAGEMENT. Delivery internals (push status, errors) are not exposed.
 */
import type { Notification, NotificationCategory, Prisma } from '../../lib/db';
import { sanitizeRoute } from './templates';

/** One in-app notification. */
export interface NotificationDTO {
  id: string;
  /** UPPER_SNAKE_CASE type, e.g. "QUOTATION_RECEIVED". */
  type: string;
  category: NotificationCategory;
  title: string;
  body: string;
  /** In-app route to open on tap (starts with "/"), or null. Use this - never a route from `data`. */
  route: string | null;
  /** Context ids (e.g. { projectId, orderId }); the raw route is not repeated here. */
  data: Record<string, unknown>;
  read: boolean;
  readAt: string | null;
  createdAt: string;
}

/** Fields read for {@link toNotificationDTO}. */
export const notificationSelect = {
  id: true,
  type: true,
  category: true,
  title: true,
  body: true,
  data: true,
  readAt: true,
  createdAt: true,
} satisfies Prisma.NotificationSelect;

function asObject(value: Prisma.JsonValue | null): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function toNotificationDTO(row: Pick<Notification, keyof typeof notificationSelect>): NotificationDTO {
  const { route, ...data } = asObject(row.data);
  return {
    id: row.id,
    type: row.type,
    category: row.category,
    title: row.title,
    body: row.body,
    route: sanitizeRoute(route),
    data,
    read: row.readAt !== null,
    readAt: row.readAt ? row.readAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}
