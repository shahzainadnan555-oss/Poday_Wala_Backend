/**
 * Payment / refund DTOs. Never expose provider secrets, raw payloads, wallet numbers (masked only), CNIC
 * digits or tokens. Next-action URLs are built here with FRESH short-lived signed tokens.
 */
import type { Payment, PaymentMethod, PaymentPurpose, PaymentStatus, Refund, RefundStatus } from '../../lib/db';
import { apiUrl, signPageToken } from './config';
import { readMeta } from './meta';
import { OPEN_STATUSES } from './state';
import { METHOD_LABELS, type NextActionDTO, type StoredNextAction } from './types';
import { asRecord } from './util';

/** Public payment shape (payer and admins). */
export interface PaymentDTO {
  id: string;
  ref: string;
  purpose: PaymentPurpose;
  referenceId: string;
  description: string;
  /** Amount charged (whole PKR) = payableAmount - discount.amount. */
  amount: number;
  /** Amount from the purpose before any discount. */
  payableAmount: number;
  discount: { code: string; amount: number } | null;
  currency: 'PKR';
  method: PaymentMethod;
  methodLabel: string;
  status: PaymentStatus;
  /** User-safe one-liner for the current status. */
  statusMessage: string;
  nextAction: NextActionDTO | null;
  expiresAt: string | null;
  paidAt: string | null;
  failedAt: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  /** Last declined attempt on a hosted page that is still open (e.g. a declined card; the customer may retry). */
  lastAttemptFailure: { code: string; message: string; at: string } | null;
  refundedAmount: number;
  /** Created by the development simulator ("TEST MODE"); always false in production. */
  isSimulated: boolean;
  invoiceId: string | null;
  /** Provider transaction reference (successful payments only). */
  providerReference: string | null;
  walletMobileMasked: string | null;
  review: { required: boolean; message: string | null };
  createdAt: string;
  updatedAt: string;
}

/** Extra fields for finance admins. */
export interface AdminPaymentDTO extends PaymentDTO {
  payerUserId: string;
  provider: string;
  providerTxnId: string | null;
  providerResponseCode: string | null;
  reviewReason: string | null;
  reviewNote: string | null;
  reviewedAt: string | null;
  inquiryCount: number;
  lastInquiryAt: string | null;
  gatewayFee: number | null;
}

function statusMessage(payment: Payment): string {
  const meta = readMeta(payment);
  const label = METHOD_LABELS[payment.method];
  switch (payment.status) {
    case 'PENDING':
      if (meta.walletInit === 'QUEUED') return `Sending the payment request to ${label}…`;
      if (payment.nextAction && asRecord(payment.nextAction)?.type === 'QR') return 'Scan the QR code with your banking or wallet app.';
      return 'Waiting for you to complete the payment.';
    case 'PROCESSING':
      return payment.method === 'CARD' ? 'Confirming your card payment…' : `Waiting for your approval in ${label}.`;
    case 'SUCCESSFUL':
      return meta.unapplied ? 'Payment received - it could not be applied and will be refunded after a quick check.' : 'Payment successful.';
    case 'PARTIALLY_REFUNDED':
      return 'Payment successful - partly refunded.';
    case 'REFUNDED':
      return 'Payment refunded.';
    case 'EXPIRED':
      return 'This payment request expired.';
    case 'FAILED':
    default:
      return payment.failureMessage ?? 'The payment was not completed.';
  }
}

function reviewMessage(payment: Payment): string | null {
  if (!payment.reviewRequired) return null;
  if (readMeta(payment).unapplied) return 'We received this payment but could not apply it. Our finance team will refund it - no action is needed from you.';
  if (payment.status === 'FAILED') return 'Our finance team is reviewing this payment and will refund any money taken.';
  return 'Our finance team is reviewing this payment.';
}

/** Builds the next action with fresh tokens (only while the payment is open). */
export function nextActionDTO(payment: Payment): NextActionDTO | null {
  if (!OPEN_STATUSES.has(payment.status)) return null;
  const stored = asRecord(payment.nextAction) as StoredNextAction | null;
  if (!stored) return null;
  const simulatorUrl = payment.isSimulated ? apiUrl(`/pay/simulator/${payment.id}?t=${signPageToken('simulator', payment.id)}`) : undefined;
  switch (stored.type) {
    case 'REDIRECT':
      return { type: 'REDIRECT', url: apiUrl(`/pay/launch/${payment.id}?t=${signPageToken('launch', payment.id)}`) };
    case 'WALLET_APPROVAL':
      return {
        type: 'WALLET_APPROVAL',
        message: stored.message,
        provider: METHOD_LABELS[payment.method],
        mobileNumberMasked: readMeta(payment).wallet?.mobileMasked ?? null,
        expiresAt: stored.expiresAt ?? payment.expiresAt?.toISOString() ?? null,
        ...(simulatorUrl ? { simulatorUrl } : {}),
      };
    case 'QR':
      return { type: 'QR', qrPayload: stored.qrPayload, expiresAt: stored.expiresAt, isTestPayload: stored.isTestPayload === true, ...(simulatorUrl ? { simulatorUrl } : {}) };
    default:
      return { type: 'NONE' };
  }
}

/** Payment → API shape. */
export function toPaymentDTO(payment: Payment, extra: { invoiceId?: string | null } = {}): PaymentDTO {
  const meta = readMeta(payment);
  const discount = meta.discount ? { code: meta.discount.code, amount: meta.discount.amount } : null;
  return {
    id: payment.id,
    ref: payment.ref,
    purpose: payment.purpose,
    referenceId: payment.referenceId,
    description: meta.description ?? 'Payment',
    amount: payment.amount,
    payableAmount: typeof meta.payableAmount === 'number' ? meta.payableAmount : payment.amount,
    discount,
    currency: 'PKR',
    method: payment.method,
    methodLabel: METHOD_LABELS[payment.method],
    status: payment.status,
    statusMessage: statusMessage(payment),
    nextAction: nextActionDTO(payment),
    expiresAt: payment.expiresAt?.toISOString() ?? null,
    paidAt: payment.paidAt?.toISOString() ?? null,
    failedAt: payment.failedAt?.toISOString() ?? null,
    failureCode: payment.failureCode,
    failureMessage: payment.failureMessage,
    lastAttemptFailure: OPEN_STATUSES.has(payment.status) ? meta.lastAttemptFailure ?? null : null,
    refundedAmount: payment.refundedAmount,
    isSimulated: payment.isSimulated,
    invoiceId: extra.invoiceId ?? null,
    providerReference: payment.status === 'SUCCESSFUL' || payment.status === 'PARTIALLY_REFUNDED' || payment.status === 'REFUNDED' ? payment.providerTxnId : null,
    walletMobileMasked: meta.wallet?.mobileMasked ?? null,
    review: { required: payment.reviewRequired, message: reviewMessage(payment) },
    createdAt: payment.createdAt.toISOString(),
    updatedAt: payment.updatedAt.toISOString(),
  };
}

/** Payment → admin shape. */
export function toAdminPaymentDTO(payment: Payment, extra: { invoiceId?: string | null } = {}): AdminPaymentDTO {
  return {
    ...toPaymentDTO(payment, extra),
    payerUserId: payment.payerUserId,
    provider: payment.provider,
    providerTxnId: payment.providerTxnId,
    providerResponseCode: payment.providerResponseCode,
    reviewReason: payment.reviewReason,
    reviewNote: payment.reviewNote,
    reviewedAt: payment.reviewedAt?.toISOString() ?? null,
    inquiryCount: payment.inquiryCount,
    lastInquiryAt: payment.lastInquiryAt?.toISOString() ?? null,
    gatewayFee: payment.gatewayFee,
  };
}

/** Refund shape. */
export interface RefundDTO {
  id: string;
  ref: string;
  paymentId: string;
  amount: number;
  reason: string;
  status: RefundStatus;
  isManual: boolean;
  manualReference: string | null;
  providerRefundId: string | null;
  failureMessage: string | null;
  complaintId: string | null;
  requestedByUserId: string;
  approvedByUserId: string | null;
  processedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Refund → API shape. */
export function toRefundDTO(refund: Refund): RefundDTO {
  return {
    id: refund.id,
    ref: refund.ref,
    paymentId: refund.paymentId,
    amount: refund.amount,
    reason: refund.reason,
    status: refund.status,
    isManual: refund.isManual,
    manualReference: refund.manualReference,
    providerRefundId: refund.providerRefundId,
    failureMessage: refund.failureMessage,
    complaintId: refund.complaintId,
    requestedByUserId: refund.requestedByUserId,
    approvedByUserId: refund.approvedByUserId,
    processedAt: refund.processedAt?.toISOString() ?? null,
    createdAt: refund.createdAt.toISOString(),
    updatedAt: refund.updatedAt.toISOString(),
  };
}
