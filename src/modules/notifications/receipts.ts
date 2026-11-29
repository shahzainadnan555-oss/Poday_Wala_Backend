/**
 * Expo push receipts - OWNER: ENGAGEMENT (docs/integrations/messaging.md §4.4). Run by the
 * `notifications.pushReceipts` job every 5 minutes (./jobs.ts); tests call {@link processPushReceipts}.
 *
 *   - PENDING tickets sent 15 min - 24 h ago are checked in chunks of 300 receipt ids (≤ 3,000 per run);
 *   - receipt ok → OK; error → ERROR with the Expo code. DeviceNotRegistered deactivates the token (unless
 *     the app re-registered it after the push was sent); InvalidCredentials / MismatchSenderId mean the
 *     FCM/APNs credentials in EAS are broken (logged as errors for operations); MessageTooBig is a bug;
 *   - a receipt not available yet stays PENDING; tickets older than 24 h without receipt become EXPIRED
 *     (Expo deletes receipts after 24 h);
 *   - when every ticket of a notification ended in ERROR, its pushStatus becomes FAILED;
 *   - tickets older than 3 days are deleted; notifications stuck at NOT_SENT for 30 min (delivery
 *     interrupted, e.g. a restart) become FAILED / "INTERRUPTED".
 */
import { prisma } from '../../lib/db';
import { logger } from '../../lib/logger';
import { chunk, getPushClient, PUSH_RECEIPT_CHUNK_SIZE, PUSH_REQUEST_TIMEOUT_MS, withTimeout, type PushClient } from './push-client';
import { deactivateTokens } from './push';

const MINUTE = 60_000;
/** Expo recommends checking receipts ~15 minutes after sending. */
export const RECEIPT_DELAY_MS = 15 * MINUTE;
/** Expo keeps receipts for 24 hours. */
export const RECEIPT_RETENTION_MS = 24 * 60 * MINUTE;
/** Our own ticket rows are kept 3 days for diagnostics. */
export const TICKET_RETENTION_MS = 3 * 24 * 60 * MINUTE;
/** A NOT_SENT notification older than this lost its delivery task. */
export const STALE_PUSH_MS = 30 * MINUTE;
const MAX_TICKETS_PER_RUN = 3_000;

/** Outcome counters of one run. */
export interface PushReceiptSummary {
  checked: number;
  ok: number;
  errors: number;
  deactivatedTokens: number;
  expired: number;
  deleted: number;
  interrupted: number;
  failedNotifications: number;
}

const CREDENTIAL_ERRORS = new Set(['InvalidCredentials', 'MismatchSenderId']);

/** Processes due receipts and housekeeping (see the module header). Never throws for provider errors. */
export async function processPushReceipts(options: { now?: Date; client?: PushClient | null } = {}): Promise<PushReceiptSummary> {
  const now = options.now ?? new Date();
  const client = options.client === undefined ? getPushClient() : options.client;
  const summary: PushReceiptSummary = { checked: 0, ok: 0, errors: 0, deactivatedTokens: 0, expired: 0, deleted: 0, interrupted: 0, failedNotifications: 0 };

  if (client) {
    const due = await prisma.pushTicket.findMany({
      where: {
        status: 'PENDING',
        createdAt: { lte: new Date(now.getTime() - RECEIPT_DELAY_MS), gt: new Date(now.getTime() - RECEIPT_RETENTION_MS) },
      },
      select: { id: true, receiptId: true, pushTokenId: true, notificationId: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
      take: MAX_TICKETS_PER_RUN,
    });
    const byReceipt = new Map(due.map((ticket) => [ticket.receiptId, ticket]));
    const erroredNotifications = new Set<string>();

    for (const ids of chunk([...byReceipt.keys()], PUSH_RECEIPT_CHUNK_SIZE)) {
      let receipts: Awaited<ReturnType<PushClient['getPushNotificationReceiptsAsync']>>;
      try {
        receipts = await withTimeout(client.getPushNotificationReceiptsAsync(ids), PUSH_REQUEST_TIMEOUT_MS, 'Expo push receipts');
      } catch (error) {
        logger.warn({ err: error, receipts: ids.length }, 'Expo push receipts request failed - will retry on the next run');
        continue;
      }
      const okIds: string[] = [];
      const errorsByCode = new Map<string, string[]>();
      const deadTokens = new Map<string, Date>();
      for (const receiptId of ids) {
        const receipt = receipts[receiptId];
        const ticket = byReceipt.get(receiptId);
        if (!receipt || !ticket) continue; // not ready yet - stays PENDING
        summary.checked += 1;
        if (receipt.status === 'ok') {
          okIds.push(ticket.id);
          summary.ok += 1;
          continue;
        }
        const code = receipt.details?.error ?? 'UNKNOWN_RECEIPT_ERROR';
        errorsByCode.set(code, [...(errorsByCode.get(code) ?? []), ticket.id]);
        summary.errors += 1;
        if (ticket.notificationId) erroredNotifications.add(ticket.notificationId);
        if (code === 'DeviceNotRegistered') {
          const previous = deadTokens.get(ticket.pushTokenId);
          if (!previous || previous < ticket.createdAt) deadTokens.set(ticket.pushTokenId, ticket.createdAt);
        } else if (CREDENTIAL_ERRORS.has(code)) {
          logger.error({ code }, 'Push credentials rejected by FCM/APNs - check the push credentials in EAS (every user is affected)');
        } else if (code === 'MessageTooBig') {
          logger.error({ code }, 'Push payload larger than 4096 bytes - shorten the notification data');
        } else if (code === 'MessageRateExceeded') {
          logger.warn({ code }, 'Push rate exceeded for a device - sending too often');
        } else {
          logger.warn({ code, message: receipt.message }, 'Push receipt error');
        }
      }
      const checkedAt = new Date();
      if (okIds.length) await prisma.pushTicket.updateMany({ where: { id: { in: okIds } }, data: { status: 'OK', checkedAt } });
      for (const [code, ticketIds] of errorsByCode) {
        await prisma.pushTicket.updateMany({ where: { id: { in: ticketIds } }, data: { status: 'ERROR', error: code.slice(0, 100), checkedAt } });
      }
      for (const [tokenId, sentAt] of deadTokens) {
        summary.deactivatedTokens += await deactivateTokens([tokenId], 'DEVICE_NOT_REGISTERED', sentAt);
      }
    }

    summary.failedNotifications = await failNotificationsWithoutDelivery([...erroredNotifications]);
  }

  const expired = await prisma.pushTicket.updateMany({
    where: { status: 'PENDING', createdAt: { lte: new Date(now.getTime() - RECEIPT_RETENTION_MS) } },
    data: { status: 'EXPIRED', checkedAt: now },
  });
  summary.expired = expired.count;
  const deleted = await prisma.pushTicket.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - TICKET_RETENTION_MS) } } });
  summary.deleted = deleted.count;
  const interrupted = await prisma.notification.updateMany({
    where: { pushStatus: 'NOT_SENT', createdAt: { lt: new Date(now.getTime() - STALE_PUSH_MS) } },
    data: { pushStatus: 'FAILED', pushError: 'INTERRUPTED' },
  });
  summary.interrupted = interrupted.count;
  return summary;
}

/** FAILED for notifications whose tickets all ended in ERROR (none OK or still PENDING). */
async function failNotificationsWithoutDelivery(notificationIds: readonly string[]): Promise<number> {
  if (notificationIds.length === 0) return 0;
  const stillGood = await prisma.pushTicket.findMany({
    where: { notificationId: { in: [...notificationIds] }, status: { in: ['OK', 'PENDING'] } },
    select: { notificationId: true },
    distinct: ['notificationId'],
  });
  const good = new Set(stillGood.map((row) => row.notificationId));
  const failed = notificationIds.filter((id) => !good.has(id));
  if (failed.length === 0) return 0;
  const errors = await prisma.pushTicket.findMany({
    where: { notificationId: { in: failed }, status: 'ERROR' },
    select: { notificationId: true, error: true },
    distinct: ['notificationId'],
  });
  let count = 0;
  for (const row of errors) {
    if (!row.notificationId) continue;
    const result = await prisma.notification.updateMany({
      where: { id: row.notificationId, pushStatus: 'SENT' },
      data: { pushStatus: 'FAILED', pushError: row.error ?? 'RECEIPT_ERROR' },
    });
    count += result.count;
  }
  return count;
}
