/**
 * Abandoned-cart reminders - OWNER: ENGAGEMENT. Job "notifications.cartReminders" (./jobs.ts, every 15 min).
 *
 * A signed-in customer whose cart has been left untouched for CART_REMINDER_DELAY_MINUTES (default 3 h,
 * ./config.ts) gets ONE "CART_REMINDER" notification (category PROMOTIONS, so the user's notification
 * preferences decide in-app / push; never email or SMS). No spam:
 *   - one reminder per cart state: after a run looked at a cart (CartReminder.evaluatedAt) the cart is only
 *     considered again once it changed (Cart.updatedAt - bumped by every cart mutation - or a later checkout);
 *   - never twice about exactly the same contents (CartReminder.fingerprint = sha256 of the sorted
 *     "productId:quantity" lines of the last reminder);
 *   - at most one reminder per user per {@link CART_REMINDER_MIN_GAP_MS} (24 h);
 *   - carts untouched for longer than {@link CART_REMINDER_MAX_AGE_MS} (7 days) are ignored, so old carts are
 *     not suddenly reminded about;
 *   - only purchasable products count (a cart of sold-out / withdrawn products gets no reminder);
 *   - only ACTIVE accounts.
 * Runs are bounded ({@link CART_REMINDER_BATCH} carts) and idempotent; the job holds an advisory lock
 * (src/lib/jobs.ts), so only one API instance sends reminders.
 */
import { createHash } from 'node:crypto';

import { prisma } from '../../lib/db';
import { logger } from '../../lib/logger';
import { purchasableProductWhere } from '../catalog/purchasable';
import { getCartReminderConfig } from './config';
import { notifyTemplate } from './service';

/** Minimum time between two reminders to the same user. */
export const CART_REMINDER_MIN_GAP_MS = 24 * 60 * 60_000;
/** Carts whose last change is older than this are never reminded about. */
export const CART_REMINDER_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** Carts handled per run. */
export const CART_REMINDER_BATCH = 200;

/** Result of one run. */
export interface CartReminderSummary {
  /** Carts looked at. */
  checked: number;
  /** Reminders sent. */
  sent: number;
  /** Carts skipped (same contents as the last reminder, nothing purchasable). */
  skipped: number;
}

/** sha256 of the sorted "productId:quantity" lines (order-independent). */
export function cartFingerprint(lines: ReadonlyArray<{ productId: string; quantity: number }>): string {
  const canonical = lines
    .map((line) => `${line.productId}:${Number(line.quantity.toFixed(3))}`)
    .sort()
    .join('|');
  return createHash('sha256').update(canonical).digest('hex');
}

interface Candidate {
  cartId: string;
  userId: string;
  fingerprint: string | null;
}

/**
 * Carts due for a look: they have items, belong to an ACTIVE user, were last changed (cart update or a
 * checkout) between {@link CART_REMINDER_MAX_AGE_MS} and `delay` ago, changed after the last evaluation and
 * the user got no reminder in the last {@link CART_REMINDER_MIN_GAP_MS}.
 */
async function findCandidates(now: Date, delayMs: number): Promise<Candidate[]> {
  const dueBefore = new Date(now.getTime() - delayMs);
  const notOlderThan = new Date(now.getTime() - CART_REMINDER_MAX_AGE_MS);
  const gapBefore = new Date(now.getTime() - CART_REMINDER_MIN_GAP_MS);
  return prisma.$queryRaw<Candidate[]>`
    SELECT c."id" AS "cartId", c."userId" AS "userId", r."fingerprint" AS "fingerprint"
    FROM (
      SELECT cart."id", cart."userId",
             GREATEST(cart."updatedAt", COALESCE((SELECT MAX(g."createdAt") FROM "OrderGroup" g WHERE g."customerId" = cart."userId"), cart."updatedAt")) AS "activityAt"
      FROM "Cart" cart
      WHERE EXISTS (SELECT 1 FROM "CartItem" i WHERE i."cartId" = cart."id")
    ) c
    JOIN "User" u ON u."id" = c."userId" AND u."status" = 'ACTIVE'
    LEFT JOIN "CartReminder" r ON r."cartId" = c."id"
    WHERE c."activityAt" <= ${dueBefore}
      AND c."activityAt" >= ${notOlderThan}
      AND (r."id" IS NULL OR r."evaluatedAt" < c."activityAt")
      AND (r."sentAt" IS NULL OR r."sentAt" <= ${gapBefore})
    ORDER BY c."activityAt" ASC
    LIMIT ${CART_REMINDER_BATCH}
  `;
}

/** Records that a run looked at a cart without sending (keeps the last reminder's fingerprint / sentAt). */
async function markEvaluated(cartId: string, now: Date): Promise<void> {
  await prisma.cartReminder.upsert({
    where: { cartId },
    create: { cartId, evaluatedAt: now },
    update: { evaluatedAt: now },
  });
}

/** One run of the job. `now` is injectable for tests. Never throws for a single cart. */
export async function sendCartReminders(now: Date = new Date(), signal?: AbortSignal): Promise<CartReminderSummary> {
  const summary: CartReminderSummary = { checked: 0, sent: 0, skipped: 0 };
  const config = getCartReminderConfig();
  if (!config.enabled) return summary;

  const candidates = await findCandidates(now, config.delayMinutes * 60_000);
  for (const candidate of candidates) {
    if (signal?.aborted) break;
    summary.checked += 1;
    try {
      const lines = await prisma.cartItem.findMany({
        where: { cartId: candidate.cartId },
        select: { productId: true, quantity: true },
      });
      if (lines.length === 0) {
        await markEvaluated(candidate.cartId, now);
        summary.skipped += 1;
        continue;
      }
      const fingerprint = cartFingerprint(lines);
      if (fingerprint === candidate.fingerprint) {
        // Exactly what we already reminded about (e.g. removed and re-added the same item).
        await markEvaluated(candidate.cartId, now);
        summary.skipped += 1;
        continue;
      }
      const purchasable = await prisma.cartItem.findMany({
        where: { cartId: candidate.cartId, product: purchasableProductWhere() },
        select: { product: { select: { name: true } } },
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
      });
      const first = purchasable[0];
      if (!first) {
        await markEvaluated(candidate.cartId, now);
        summary.skipped += 1;
        continue;
      }

      // Record first: a crash after this point can miss one reminder, never send two.
      await prisma.cartReminder.upsert({
        where: { cartId: candidate.cartId },
        create: { cartId: candidate.cartId, fingerprint, itemCount: purchasable.length, sentAt: now, evaluatedAt: now },
        update: { fingerprint, itemCount: purchasable.length, sentAt: now, evaluatedAt: now, notificationId: null },
      });
      const notificationId = await notifyTemplate('CART_REMINDER', candidate.userId, {
        itemCount: purchasable.length,
        firstItemName: first.product.name,
      });
      if (notificationId) {
        await prisma.cartReminder.update({ where: { cartId: candidate.cartId }, data: { notificationId } });
      }
      summary.sent += 1;
    } catch (error) {
      logger.error({ err: error, cartId: candidate.cartId }, 'Cart reminder failed');
    }
  }
  return summary;
}
