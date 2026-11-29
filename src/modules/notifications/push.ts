/**
 * Expo push delivery - OWNER: ENGAGEMENT (docs/integrations/messaging.md §4.2-§4.4).
 *
 * For one notification content and its recipients:
 *   1. load the recipients' ACTIVE push tokens (invalid token strings are deactivated);
 *   2. build ONE message per token: { to, title, body, data: { notificationId, route, type }, sound,
 *      priority, channelId: "default", badge: unread count } - so ticket[i] belongs to token[i];
 *   3. send in chunks of 100 (each request bounded by a timeout);
 *   4. "ok" tickets are stored as PushTicket rows (receipts are checked later by ./receipts.ts);
 *      a DeviceNotRegistered ticket deactivates the token immediately;
 *   5. Notification.pushStatus becomes SENT (at least one ok ticket), FAILED (pushError = first error)
 *      or SKIPPED (pushError = NO_ACTIVE_DEVICE / PUSH_DISABLED).
 * Never throws: errors are logged and recorded on the notification rows.
 */
import type { NotificationCategory } from '../../lib/db';
import { prisma } from '../../lib/db';
import { logger } from '../../lib/logger';
import {
  chunk,
  getPushClient,
  isExpoPushToken,
  PUSH_REQUEST_TIMEOUT_MS,
  PUSH_SEND_CHUNK_SIZE,
  withTimeout,
  type ExpoPushMessage,
  type ExpoPushTicket,
  type PushClient,
} from './push-client';
import type { PushPriority } from './templates';

/** Android notification channel the app creates at start-up (expo-notifications `defaultChannel`). */
export const ANDROID_CHANNEL_ID = 'default';
/** Push title / body limits (the in-app notification keeps the full text). */
const PUSH_TITLE_MAX = 120;
const PUSH_BODY_MAX = 240;
/** Promotions are not worth delivering days late. */
const PROMOTION_TTL_SECONDS = 24 * 60 * 60;

/** Content pushed to every recipient. */
export interface PushContent {
  type: string;
  category: NotificationCategory;
  title: string;
  body: string;
  route: string | null;
  priority: PushPriority;
}

/** One recipient: the user and, when an in-app row exists, its notification id. */
export interface PushTarget {
  userId: string;
  notificationId: string | null;
}

/** Outcome counters (for logs and tests). */
export interface PushDeliverySummary {
  tokens: number;
  sent: number;
  failed: number;
  deactivatedTokens: number;
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

type TokenRow = { id: string; userId: string; token: string };

/** Marks notifications whose push was not attempted (no device / push disabled). */
export async function markPushSkipped(notificationIds: readonly string[], reason: string): Promise<void> {
  if (notificationIds.length === 0) return;
  await prisma.notification.updateMany({ where: { id: { in: [...notificationIds] }, pushStatus: 'NOT_SENT' }, data: { pushStatus: 'SKIPPED', pushError: reason } });
}

/** Unread in-app notifications per user (iOS app-icon badge). */
async function unreadCounts(userIds: readonly string[]): Promise<Map<string, number>> {
  if (userIds.length === 0) return new Map();
  const rows = await prisma.notification.groupBy({ by: ['userId'], where: { userId: { in: [...userIds] }, readAt: null }, _count: { _all: true } });
  return new Map(rows.map((row) => [row.userId, row._count._all]));
}

/** Deactivates tokens that were not re-registered after `since` (a fresh registration wins). */
export async function deactivateTokens(tokenIds: readonly string[], reason: string, since: Date): Promise<number> {
  if (tokenIds.length === 0) return 0;
  const result = await prisma.pushToken.updateMany({
    where: { id: { in: [...tokenIds] }, active: true, lastSeenAt: { lte: since } },
    data: { active: false, deactivatedAt: new Date(), deactivatedReason: reason },
  });
  return result.count;
}

/** Sends the push for `targets` (see the module header). Never throws. */
export async function deliverPush(content: PushContent, targets: readonly PushTarget[], client: PushClient | null = getPushClient()): Promise<PushDeliverySummary> {
  const summary: PushDeliverySummary = { tokens: 0, sent: 0, failed: 0, deactivatedTokens: 0 };
  const notificationIds = targets.map((t) => t.notificationId).filter((id): id is string => id !== null);
  try {
    if (!client) {
      await markPushSkipped(notificationIds, 'PUSH_DISABLED');
      return summary;
    }
    const startedAt = new Date();
    const userIds = [...new Set(targets.map((t) => t.userId))];
    const rows: TokenRow[] = await prisma.pushToken.findMany({
      where: { userId: { in: userIds }, active: true },
      select: { id: true, userId: true, token: true },
      orderBy: { lastSeenAt: 'desc' },
    });
    const invalid = rows.filter((row) => !isExpoPushToken(row.token));
    if (invalid.length) summary.deactivatedTokens += await deactivateTokens(invalid.map((row) => row.id), 'INVALID_TOKEN', startedAt);
    const tokens = rows.filter((row) => isExpoPushToken(row.token));
    summary.tokens = tokens.length;

    const tokensByUser = new Map<string, TokenRow[]>();
    for (const token of tokens) tokensByUser.set(token.userId, [...(tokensByUser.get(token.userId) ?? []), token]);
    const withoutDevice = targets.filter((t) => t.notificationId && !tokensByUser.has(t.userId)).map((t) => t.notificationId as string);
    await markPushSkipped(withoutDevice, 'NO_ACTIVE_DEVICE');

    const badges = await unreadCounts([...tokensByUser.keys()]);
    const outgoing: Array<{ message: ExpoPushMessage; tokenId: string; notificationId: string | null }> = [];
    for (const target of targets) {
      for (const token of tokensByUser.get(target.userId) ?? []) {
        outgoing.push({
          tokenId: token.id,
          notificationId: target.notificationId,
          message: {
            to: token.token,
            title: clip(content.title, PUSH_TITLE_MAX),
            body: clip(content.body, PUSH_BODY_MAX),
            data: { notificationId: target.notificationId, route: content.route, type: content.type, category: content.category },
            sound: 'default',
            priority: content.priority,
            channelId: ANDROID_CHANNEL_ID,
            badge: badges.get(target.userId) ?? 0,
            ...(content.category === 'PROMOTIONS' ? { ttl: PROMOTION_TTL_SECONDS } : {}),
          },
        });
      }
    }
    if (outgoing.length === 0) return summary;

    const okTickets: Array<{ receiptId: string; pushTokenId: string; notificationId: string | null }> = [];
    const notRegistered = new Set<string>();
    const errorsByNotification = new Map<string, string>();
    const okNotifications = new Set<string>();

    for (const batch of chunk(outgoing, PUSH_SEND_CHUNK_SIZE)) {
      let tickets: ExpoPushTicket[];
      try {
        tickets = await withTimeout(client.sendPushNotificationsAsync(batch.map((item) => item.message)), PUSH_REQUEST_TIMEOUT_MS, 'Expo push send');
      } catch (error) {
        const code = requestErrorCode(error);
        logger.warn({ err: error, code, messages: batch.length, type: content.type }, 'Expo push request failed');
        for (const item of batch) if (item.notificationId && !errorsByNotification.has(item.notificationId)) errorsByNotification.set(item.notificationId, code);
        summary.failed += batch.length;
        continue;
      }
      batch.forEach((item, index) => {
        const ticket = tickets[index];
        if (ticket?.status === 'ok') {
          okTickets.push({ receiptId: ticket.id, pushTokenId: item.tokenId, notificationId: item.notificationId });
          if (item.notificationId) okNotifications.add(item.notificationId);
          summary.sent += 1;
          return;
        }
        const code = ticket?.details?.error ?? 'UNKNOWN_TICKET_ERROR';
        if (code === 'DeviceNotRegistered') notRegistered.add(item.tokenId);
        if (item.notificationId && !errorsByNotification.has(item.notificationId)) errorsByNotification.set(item.notificationId, code);
        summary.failed += 1;
        if (code !== 'DeviceNotRegistered') logger.warn({ code, type: content.type }, 'Expo rejected a push message');
      });
    }

    if (okTickets.length) await prisma.pushTicket.createMany({ data: okTickets, skipDuplicates: true });
    if (notRegistered.size) summary.deactivatedTokens += await deactivateTokens([...notRegistered], 'DEVICE_NOT_REGISTERED', startedAt);

    if (okNotifications.size) {
      await prisma.notification.updateMany({ where: { id: { in: [...okNotifications] } }, data: { pushStatus: 'SENT', pushError: null } });
    }
    const failedByCode = new Map<string, string[]>();
    for (const [notificationId, code] of errorsByNotification) {
      if (okNotifications.has(notificationId)) continue;
      failedByCode.set(code, [...(failedByCode.get(code) ?? []), notificationId]);
    }
    for (const [code, ids] of failedByCode) {
      await prisma.notification.updateMany({ where: { id: { in: ids } }, data: { pushStatus: 'FAILED', pushError: code.slice(0, 200) } });
    }
    return summary;
  } catch (error) {
    logger.error({ err: error, type: content.type }, 'Push delivery failed');
    await prisma.notification
      .updateMany({ where: { id: { in: notificationIds }, pushStatus: 'NOT_SENT' }, data: { pushStatus: 'FAILED', pushError: 'DELIVERY_ERROR' } })
      .catch(() => undefined);
    return summary;
  }
}

/** Short code for a failed Expo request (HTTP status / API error code / timeout). */
function requestErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const { code, statusCode } = error as { code?: unknown; statusCode?: unknown };
    if (typeof code === 'string' && code) return `EXPO_${code}`.slice(0, 100);
    if (typeof statusCode === 'number') return `EXPO_HTTP_${statusCode}`;
  }
  return 'EXPO_REQUEST_FAILED';
}
