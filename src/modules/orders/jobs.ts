/**
 * Order background jobs - OWNER: COMMERCE (registered at import time; imported by ./register.ts).
 *
 *   orders.expireUnpaid  (every minute)   AWAITING_PAYMENT checkouts past expiresAt → EXPIRED, their orders
 *                                          CANCELLED and reserved stock released. Checkouts with a payment
 *                                          still PENDING / PROCESSING are skipped until it resolves (at most
 *                                          payments.expiryMinutes + 30 min after it started).
 *                                          Also deletes expired checkout idempotency records.
 *   orders.autoComplete  (every 15 min)   DELIVERED orders older than orders.autoCompleteDays (default 3)
 *                                          → COMPLETED, commission EARNED.
 * Both are idempotent and process bounded batches; the functions are exported for tests.
 */
import { prisma } from '../../lib/db';
import { registerJob } from '../../lib/jobs';
import { logger } from '../../lib/logger';
import { getSetting } from '../../lib/settings';
import { notify } from '../notifications/service';
import { deleteExpiredIdempotencyRecords } from './idempotency';
import { notifySupplier } from './notify';
import { autoCompleteDays, completeOrderTx } from './service';
import { releaseOrderStock } from './stock';

export const EXPIRE_UNPAID_JOB = 'orders.expireUnpaid';
export const AUTO_COMPLETE_JOB = 'orders.autoComplete';

const BATCH = 100;
const MAX_PER_RUN = 1000;

/** Expires unpaid checkouts whose payment window ended. */
export async function expireUnpaidOrderGroups(now: Date = new Date()): Promise<{ expired: number; skipped: number }> {
  const paymentExpiryMinutes = await getSetting('payments.expiryMinutes');
  const staleAttemptBefore = new Date(now.getTime() - (paymentExpiryMinutes + 30) * 60_000);
  let expired = 0;
  let skipped = 0;
  const skippedIds: string[] = [];
  while (expired + skipped < MAX_PER_RUN) {
    const candidates = await prisma.orderGroup.findMany({
      where: { status: 'AWAITING_PAYMENT', expiresAt: { lte: now }, id: { notIn: skippedIds } },
      orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
      take: BATCH,
      select: { id: true, ref: true, customerId: true },
    });
    if (candidates.length === 0) break;
    for (const candidate of candidates) {
      const attemptInProgress = await prisma.payment.count({
        where: { purpose: 'ORDER', referenceId: candidate.id, status: { in: ['PENDING', 'PROCESSING'] }, createdAt: { gt: staleAttemptBefore } },
      });
      if (attemptInProgress > 0) {
        skipped += 1;
        skippedIds.push(candidate.id);
        continue;
      }
      const done = await prisma.$transaction(async (tx) => {
        const moved = await tx.orderGroup.updateMany({ where: { id: candidate.id, status: 'AWAITING_PAYMENT' }, data: { status: 'EXPIRED' } });
        if (moved.count === 0) return false;
        const orders = await tx.order.findMany({ where: { groupId: candidate.id, status: 'AWAITING_PAYMENT' }, select: { id: true } });
        for (const order of orders) {
          await tx.order.update({ where: { id: order.id }, data: { status: 'CANCELLED', cancelledAt: now, cancelledReason: 'Payment was not completed in time' } });
          await tx.orderStatusEvent.create({ data: { orderId: order.id, fromStatus: 'AWAITING_PAYMENT', toStatus: 'CANCELLED', actorUserId: null, note: 'Payment was not completed in time' } });
          await releaseOrderStock(tx, order.id, null, 'Unpaid order expired');
        }
        return true;
      });
      if (!done) {
        skippedIds.push(candidate.id);
        continue;
      }
      expired += 1;
      await notify({
        userId: candidate.customerId,
        type: 'ORDER_EXPIRED',
        title: 'Order expired',
        body: `Order ${candidate.ref} was cancelled because the payment was not completed in time. You can order the items again any time.`,
        data: { route: '/orders', groupId: candidate.id },
        category: 'ORDERS',
      });
    }
  }
  await deleteExpiredIdempotencyRecords(now);
  return { expired, skipped };
}

/** Completes DELIVERED orders after the auto-complete period (commission EARNED). */
export async function autoCompleteDeliveredOrders(now: Date = new Date()): Promise<{ completed: number }> {
  const days = await autoCompleteDays();
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  let completed = 0;
  const seen: string[] = [];
  while (completed < MAX_PER_RUN) {
    const orders = await prisma.order.findMany({
      where: { status: 'DELIVERED', deliveredAt: { lte: cutoff }, id: { notIn: seen } },
      orderBy: [{ deliveredAt: 'asc' }, { id: 'asc' }],
      take: BATCH,
      select: { id: true, ref: true, status: true, deliveredAt: true, customerId: true, supplier: { select: { userId: true } } },
    });
    if (orders.length === 0) break;
    for (const order of orders) {
      seen.push(order.id);
      const done = await prisma.$transaction((tx) => completeOrderTx(tx, order, null, `Completed automatically ${days} days after delivery`));
      if (!done) continue;
      completed += 1;
      await notifySupplier(
        { id: order.id, ref: order.ref, supplierUserId: order.supplier.userId },
        'ORDER_COMPLETED',
        'Order completed',
        `Order ${order.ref} was completed automatically ${days} days after delivery.`,
      );
    }
  }
  return { completed };
}

registerJob(EXPIRE_UNPAID_JOB, 60_000, async ({ log }) => {
  const result = await expireUnpaidOrderGroups();
  if (result.expired > 0 || result.skipped > 0) log.info(result, 'Expired unpaid checkouts');
});

registerJob(AUTO_COMPLETE_JOB, 15 * 60_000, async ({ log }) => {
  const result = await autoCompleteDeliveredOrders();
  if (result.completed > 0) log.info(result, 'Auto-completed delivered orders');
});

logger.debug({ jobs: [EXPIRE_UNPAID_JOB, AUTO_COMPLETE_JOB] }, 'Order jobs registered');
