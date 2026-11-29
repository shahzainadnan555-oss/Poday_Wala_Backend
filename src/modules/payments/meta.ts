/**
 * Payment.metadata shape and row-locking helpers.
 *
 * Payment.metadata is written ONLY while the payment row is locked (SELECT ... FOR UPDATE inside a
 * transaction) so concurrent callbacks, polls and simulator actions never lose each other's updates.
 */
import { Prisma, prisma, type Payment, type Tx } from '../../lib/db';
import { asRecord } from './util';

/** Simulated provider-side state (dev simulator only). */
export interface SimState {
  /** AWAITING → the customer has not acted yet. */
  state: 'AWAITING' | 'PAID' | 'DECLINED' | 'CANCELLED' | 'EXPIRED' | 'REVERSED';
  /** Test scenarios that make the emulated provider report something wrong. */
  scenario?: 'WRONG_AMOUNT' | 'WRONG_CURRENCY' | 'CASH' | null;
  declineCode?: string | null;
  tracker?: string | null;
  raast?: { kind: 'DYNAMIC_QR' | 'RTP'; requestId: string; expiresAt: string } | null;
  refundedMinor?: number;
  updatedAt?: string;
}

/** Known metadata keys (provider sections are free-form objects). */
export interface PaymentMetadata {
  description?: string;
  /** Amount from the purpose handler before any discount (whole PKR). */
  payableAmount?: number;
  discount?: { codeId: string; code: string; amount: number } | null;
  wallet?: { mobileMasked: string | null; fingerprint: string; enc?: string | null } | null;
  walletInit?: 'QUEUED' | 'SENT' | null;
  walletQueuedAt?: string | null;
  walletSentAt?: string | null;
  raastFlow?: 'DYNAMIC_QR' | 'RTP_NOW' | null;
  lastLaunchAt?: string | null;
  lastAttemptFailure?: { code: string; message: string; at: string } | null;
  /** Money received but not applied to the purpose (late/duplicate payment) - to be refunded or resolved. */
  unapplied?: boolean;
  lateSuccess?: boolean;
  review?: Record<string, unknown> | null;
  sim?: SimState | null;
  jazzcash?: Record<string, unknown>;
  easypaisa?: Record<string, unknown>;
  safepay?: Record<string, unknown>;
  [key: string]: unknown;
}

/** Typed view of Payment.metadata. */
export function readMeta(payment: Pick<Payment, 'metadata'>): PaymentMetadata {
  return (asRecord(payment.metadata) ?? {}) as PaymentMetadata;
}

const PROVIDER_SECTIONS = new Set(['jazzcash', 'easypaisa', 'safepay', 'review', 'sim']);

/** Merges `patch` into metadata (provider sections are merged one level deep; undefined removes a key). */
export function mergeMeta(current: PaymentMetadata, patch: Partial<PaymentMetadata>): PaymentMetadata {
  const next: PaymentMetadata = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      delete next[key];
    } else if (PROVIDER_SECTIONS.has(key) && asRecord(value) && asRecord(current[key])) {
      next[key] = { ...(current[key] as Record<string, unknown>), ...(value as Record<string, unknown>) };
    } else {
      next[key] = value;
    }
  }
  return next;
}

/** JSON value for Prisma. */
export function metaJson(meta: PaymentMetadata): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(meta)) as Prisma.InputJsonValue;
}

/** Locks the payment row (SELECT ... FOR UPDATE) and returns the fresh row. Throws when missing. */
export async function lockPayment(tx: Tx, paymentId: string): Promise<Payment> {
  await tx.$queryRaw`SELECT "id" FROM "Payment" WHERE "id" = ${paymentId}::uuid FOR UPDATE`;
  return tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
}

/** Serializes success handling per (purpose, referenceId) with a transaction-scoped advisory lock. */
export async function lockPaymentReference(tx: Tx, purpose: string, referenceId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 AS "locked" FROM pg_advisory_xact_lock(hashtextextended(${`payment-ref:${purpose}:${referenceId}`}, 0))`;
}

/** Locks the row, merges a metadata patch (+ optional column updates) and returns the updated row. */
export async function patchPayment(
  tx: Tx,
  paymentId: string,
  patch: Partial<PaymentMetadata>,
  data: Omit<Prisma.PaymentUpdateInput, 'metadata'> = {},
): Promise<Payment> {
  const payment = await lockPayment(tx, paymentId);
  return tx.payment.update({ where: { id: paymentId }, data: { ...data, metadata: metaJson(mergeMeta(readMeta(payment), patch)) } });
}

/** {@link patchPayment} in its own short transaction. */
export async function patchPaymentNow(paymentId: string, patch: Partial<PaymentMetadata>, data: Omit<Prisma.PaymentUpdateInput, 'metadata'> = {}): Promise<Payment> {
  return prisma.$transaction((tx) => patchPayment(tx, paymentId, patch, data));
}
