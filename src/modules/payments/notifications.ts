/**
 * Payment notifications - always sent AFTER the database transaction commits (notify never throws).
 * Single-vendor: only the payer (and finance staff for reviews) is told. Poday Wala staff learn about paid
 * orders and bookings through the order / booking notices (NEW_ORDER, BOOKING_PAYMENT_RECEIVED).
 */
import { prisma, type Payment, type Refund } from '../../lib/db';
import { logger } from '../../lib/logger';
import { notify, notifyMany } from '../notifications/service';
import { readMeta } from './meta';
import { METHOD_LABELS } from './types';
import { rupees } from './util';

/** Admins who handle money: ADMIN role with FINANCE (or SUPER_ADMIN) permission, active. */
export async function financeAdminIds(): Promise<string[]> {
  const rows = await prisma.user.findMany({
    where: {
      roles: { has: 'ADMIN' },
      status: 'ACTIVE',
      OR: [{ adminPermissions: { has: 'FINANCE' } }, { adminPermissions: { has: 'SUPER_ADMIN' } }],
    },
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

/** Notifies finance admins (e.g. a payment needs review). */
export async function notifyFinanceAdmins(input: { type: string; title: string; body: string; data?: Record<string, unknown> }): Promise<void> {
  try {
    const ids = await financeAdminIds();
    if (ids.length === 0) {
      logger.warn({ type: input.type }, 'No finance admin to notify');
      return;
    }
    await notifyMany(ids, { ...input, category: 'PAYMENTS' });
  } catch (error) {
    logger.error({ err: error, type: input.type }, 'Finance admins could not be notified');
  }
}

function describe(payment: Payment): string {
  return readMeta(payment).description ?? 'your purchase';
}

/** Payer after a verified success. */
export async function notifyPaymentSucceeded(payment: Payment, extra: { invoiceId: string | null }): Promise<void> {
  const method = METHOD_LABELS[payment.method];
  await notify({
    userId: payment.payerUserId,
    type: 'PAYMENT_SUCCEEDED',
    title: 'Payment successful',
    body: `${rupees(payment.amount)} paid digitally via ${method} for ${describe(payment)}.`,
    data: { route: `/pay/${payment.id}`, paymentId: payment.id, purpose: payment.purpose, referenceId: payment.referenceId, invoiceId: extra.invoiceId },
    category: 'PAYMENTS',
  });
}

/** Payer after a provider-reported failure (not for the payer's own cancellation). */
export async function notifyPaymentFailed(payment: Payment): Promise<void> {
  if (payment.failureCode === 'CANCELLED_BY_USER') return;
  await notify({
    userId: payment.payerUserId,
    type: payment.status === 'EXPIRED' ? 'PAYMENT_EXPIRED' : 'PAYMENT_FAILED',
    title: payment.status === 'EXPIRED' ? 'Payment request expired' : 'Payment not completed',
    body: payment.failureMessage ?? 'Your payment could not be completed. No money was taken by Poday Wala; you can try again.',
    data: { route: `/pay/${payment.id}`, paymentId: payment.id, purpose: payment.purpose, referenceId: payment.referenceId },
    category: 'PAYMENTS',
  });
}

/** Finance + payer when a payment is flagged for review. */
export async function notifyPaymentFlagged(payment: Payment, reason: string, payerMessage: string | null): Promise<void> {
  await notifyFinanceAdmins({
    type: 'PAYMENT_REVIEW_REQUIRED',
    title: 'Payment needs review',
    body: `${payment.ref} (${rupees(payment.amount)}, ${METHOD_LABELS[payment.method]}): ${reason.replace(/_/g, ' ').toLowerCase()}.`,
    data: { paymentId: payment.id, ref: payment.ref, reason },
  });
  if (payerMessage) {
    await notify({
      userId: payment.payerUserId,
      type: 'PAYMENT_UNDER_REVIEW',
      title: 'We are checking your payment',
      body: payerMessage,
      data: { route: `/pay/${payment.id}`, paymentId: payment.id },
      category: 'PAYMENTS',
    });
  }
}

/** Payer after a completed refund. */
export async function notifyRefundCompleted(payment: Payment, refund: Refund): Promise<void> {
  await notify({
    userId: payment.payerUserId,
    type: 'REFUND_COMPLETED',
    title: 'Refund completed',
    body: `${rupees(refund.amount)} has been refunded for ${describe(payment)} (${refund.ref}). Your bank or wallet may take a few working days to show it.`,
    data: { route: `/pay/${payment.id}`, paymentId: payment.id, refundId: refund.id },
    category: 'PAYMENTS',
  });
}
