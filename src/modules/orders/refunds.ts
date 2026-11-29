/**
 * Refund requests for orders - OWNER: COMMERCE (refunds themselves are owned by PAYMENTS).
 *
 * When a PAID order is cancelled (by the customer before confirmation, or by the supplier before dispatch)
 * the order moves to REFUND_PENDING, its stock is released and - after the cancellation transaction
 * committed - a FULL refund of the order total is requested through the PAYMENTS refunds service
 * (src/modules/payments/refunds.ts requestRefund: a REQUESTED Refund, finance admins notified). The Refund id
 * is stored on the order (Order.refundId) so the completed refund can be matched to it.
 *
 * Finance approves / completes the refund in the admin app; PAYMENTS then reverses the ledger and the
 * commission records and calls the ORDER handler's onRefunded (./payment-handler.ts), which marks the order
 * REFUNDED. If the request cannot be created (e.g. the payment is already being refunded), the order stays
 * REFUND_PENDING, an AuditLog "orders.refund.request_failed" is written and finance admins are notified so it
 * is handled manually - never silently dropped.
 */
import { audit } from '../../lib/audit';
import { prisma } from '../../lib/db';
import { logger } from '../../lib/logger';
import { formatPKR } from '../../lib/money';
import { notifyMany } from '../notifications/service';
import { requestRefund } from '../payments/refunds';
import { financeAdminIds } from './notify';

/** What to refund. */
export interface OrderRefundRequest {
  paymentId: string;
  amount: number;
  reason: string;
  /** The user asking for the refund (the customer for system-initiated refunds). */
  requestedByUserId: string;
  /** Orders the refund is for (their refundId is set). Empty for a whole unapplied payment. */
  orderIds: string[];
  /** Human reference for messages (order or checkout ref). */
  ref: string;
}

/** Outcome of a refund request. */
export type OrderRefundResult = { status: 'REQUESTED'; refundId: string } | { status: 'MANUAL_REVIEW' };

/** Requests a refund (see module doc). Never throws: failures leave the order REFUND_PENDING for admins. */
export async function requestOrderRefund(request: OrderRefundRequest): Promise<OrderRefundResult> {
  try {
    const refund = await requestRefund({
      paymentId: request.paymentId,
      amount: request.amount,
      reason: `${request.ref}: ${request.reason}`.slice(0, 1000),
      requestedByUserId: request.requestedByUserId,
    });
    await linkRefund(request.orderIds, { status: 'REQUESTED', refundId: refund.id });
    return { status: 'REQUESTED', refundId: refund.id };
  } catch (error) {
    logger.error({ err: error, paymentId: request.paymentId, orderIds: request.orderIds }, 'Order refund request failed; queued for manual handling');
    try {
      await audit({
        actorUserId: request.requestedByUserId,
        action: 'orders.refund.request_failed',
        entityType: 'Payment',
        entityId: request.paymentId,
        after: { amount: request.amount, reason: request.reason, orderIds: request.orderIds, ref: request.ref, error: error instanceof Error ? error.message : String(error) },
      });
      await notifyMany(await financeAdminIds(), {
        type: 'REFUND_NEEDED',
        title: 'Refund needs attention',
        body: `${request.ref}: a refund of ${formatPKR(request.amount)} could not be requested automatically. Please refund it manually. Reason: ${request.reason}`,
        data: { route: '/admin/refunds', paymentId: request.paymentId, orderIds: request.orderIds },
        category: 'PAYMENTS',
      });
    } catch (inner) {
      logger.error({ err: inner, paymentId: request.paymentId }, 'Could not record the failed refund request');
    }
    return { status: 'MANUAL_REVIEW' };
  }
}

/** Stores the refund id on the orders after a successful request. */
export async function linkRefund(orderIds: readonly string[], result: OrderRefundResult): Promise<void> {
  if (result.status !== 'REQUESTED' || orderIds.length === 0) return;
  await prisma.order.updateMany({ where: { id: { in: [...orderIds] } }, data: { refundId: result.refundId } });
}
