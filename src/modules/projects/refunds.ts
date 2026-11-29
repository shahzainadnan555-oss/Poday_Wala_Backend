/**
 * Projects - refund requests for bookings through the PAYMENTS refunds service
 * (src/modules/payments/refunds.ts requestRefund). OWNER: PROJECTS.
 *
 * Opens one REQUESTED refund per successful payment of the booking for its refundable remainder (finance
 * admins are notified by the payments module and approve / complete them). When a refund completes, the
 * payments module reverses the ledger and commissions and calls our onRefunded (./payments.ts), which moves
 * the booking and project to REFUNDED once everything collected has been refunded.
 */
import { prisma, type Refund } from '../../lib/db';
import { logger } from '../../lib/logger';
import { formatPKR } from '../../lib/money';
import { getRefundableAmount, requestRefund } from '../payments/refunds';
import { notifyAdmins } from './notifications';

/** Result of {@link requestBookingRefunds}. */
export interface BookingRefundRequests {
  refunds: Refund[];
  requestedAmount: number;
  /** Amount that could not be requested automatically (finance was alerted). */
  failedAmount: number;
}

/** Opens refund requests for everything still refundable on a booking. Never throws (failures alert finance). */
export async function requestBookingRefunds(input: {
  bookingId: string;
  reason: string;
  requestedByUserId: string;
  complaintId?: string | null;
}): Promise<BookingRefundRequests> {
  const booking = await prisma.booking.findUnique({ where: { id: input.bookingId }, select: { id: true, ref: true, milestones: { select: { id: true } } } });
  if (!booking) return { refunds: [], requestedAmount: 0, failedAmount: 0 };
  const payments = await prisma.payment.findMany({
    where: {
      status: { in: ['SUCCESSFUL', 'PARTIALLY_REFUNDED'] },
      OR: [{ purpose: 'BOOKING', referenceId: booking.id }, { purpose: 'MILESTONE', referenceId: { in: booking.milestones.map((m) => m.id) } }],
    },
    select: { id: true, ref: true },
    orderBy: { createdAt: 'asc' },
  });
  const refunds: Refund[] = [];
  let requestedAmount = 0;
  let failedAmount = 0;
  for (const payment of payments) {
    let amount = 0;
    try {
      amount = await getRefundableAmount(payment.id);
      if (amount <= 0) continue;
      const refund = await requestRefund({
        paymentId: payment.id,
        amount,
        reason: input.reason.slice(0, 900),
        requestedByUserId: input.requestedByUserId,
        complaintId: input.complaintId ?? null,
      });
      refunds.push(refund);
      requestedAmount += amount;
    } catch (error) {
      failedAmount += amount;
      logger.error({ err: error, bookingId: booking.id, paymentId: payment.id }, 'Refund request for a booking payment failed');
    }
  }
  if (failedAmount > 0) {
    await notifyAdmins(['FINANCE', 'PROJECTS'], {
      type: 'REFUND_REQUIRED',
      title: 'Refund needs manual action',
      body: `A refund of ${formatPKR(failedAmount)} for booking ${booking.ref} could not be requested automatically. Please refund the customer manually.`,
      route: `/admin/bookings/${booking.id}`,
      data: { bookingId: booking.id, amount: failedAmount },
      category: 'PAYMENTS',
    });
  }
  return { refunds, requestedAmount, failedAmount };
}
