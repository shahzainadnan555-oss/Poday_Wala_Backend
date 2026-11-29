/**
 * SMS delivery reports (DLR) → OtpRequest.deliveryStatus - OWNER: AUTH.
 *
 * Only delivery receipts may set DELIVERED (ARCHITECTURE.md §6). Reports can arrive late, twice or out of
 * order (Twilio says so explicitly), so updates are forward-only and idempotent:
 *   QUEUED → SENT/UNKNOWN → FAILED/UNDELIVERED → DELIVERED (DELIVERED is final, never downgraded).
 * A report is applied only when provider + message id match a stored OtpRequest (and, when given, the
 * recipient matches its phone). Forged reports can at most change the displayed delivery status - they
 * can never verify a code.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import { prisma, type SmsDeliveryStatus } from '../../lib/db';
import { logger } from '../../lib/logger';
import { normalizePkMobile } from '../../lib/phone';
import type { SmsProviderKey } from './config';

const RANK: Record<SmsDeliveryStatus, number> = {
  QUEUED: 0,
  SENT: 1,
  UNKNOWN: 1,
  FAILED: 2,
  UNDELIVERED: 2,
  DELIVERED: 3,
};

/** Input of {@link applyDeliveryReport}. */
export interface DeliveryReport {
  provider: SmsProviderKey;
  providerMessageId: string;
  status: SmsDeliveryStatus;
  /** Provider error / status detail for failures (stored in deliveryError). */
  error?: string | null;
  /** Recipient reported by the provider (cross-checked against the stored phone). */
  recipient?: string | null;
}

/** Outcome of {@link applyDeliveryReport}. */
export type DeliveryReportOutcome = 'updated' | 'unchanged' | 'unknown_message' | 'recipient_mismatch';

/** Applies a delivery report to the matching OtpRequest (forward-only, idempotent). */
export async function applyDeliveryReport(report: DeliveryReport): Promise<DeliveryReportOutcome> {
  const messageId = report.providerMessageId.trim();
  if (!messageId) return 'unknown_message';
  const request = await prisma.otpRequest.findFirst({
    where: { smsProvider: report.provider, providerMessageId: messageId },
    select: { id: true, phone: true, deliveryStatus: true },
    orderBy: { createdAt: 'desc' },
  });
  if (!request) {
    logger.info({ provider: report.provider }, 'Delivery report for an unknown message ignored');
    return 'unknown_message';
  }
  if (report.recipient) {
    const recipient = normalizePkMobile(report.recipient);
    if (recipient !== request.phone) {
      logger.warn({ provider: report.provider, otpRequestId: request.id }, 'Delivery report recipient does not match - ignored');
      return 'recipient_mismatch';
    }
  }
  const current = request.deliveryStatus;
  if (RANK[report.status] <= RANK[current]) return 'unchanged';

  const failed = report.status === 'FAILED' || report.status === 'UNDELIVERED';
  const result = await prisma.otpRequest.updateMany({
    // Optimistic concurrency: only move forward from the status we read.
    where: { id: request.id, deliveryStatus: current },
    data: {
      deliveryStatus: report.status,
      ...(report.status === 'DELIVERED' ? { deliveredAt: new Date(), deliveryError: null } : {}),
      ...(failed ? { deliveryError: (report.error ?? report.status).slice(0, 200) } : {}),
    },
  });
  return result.count === 1 ? 'updated' : 'unchanged';
}

// ---------------------------------------------------------------------------------------------------
// Provider status mapping
// ---------------------------------------------------------------------------------------------------

/** Twilio MessageStatus → SmsDeliveryStatus (docs/integrations/messaging.md §2.5.5). */
export function mapTwilioStatus(status: string): SmsDeliveryStatus {
  switch (status.trim().toLowerCase()) {
    case 'queued':
    case 'accepted':
    case 'scheduled':
    case 'sending':
      return 'QUEUED';
    case 'sent':
      return 'SENT';
    case 'delivered':
    case 'read':
      return 'DELIVERED';
    case 'undelivered':
      return 'UNDELIVERED';
    case 'failed':
    case 'canceled':
      return 'FAILED';
    default:
      return 'UNKNOWN';
  }
}

/** Veevo DELIVERY_STATUS (SMPP `stat:` naming) → SmsDeliveryStatus (docs/integrations/messaging.md §2.4.5). */
export function mapVeevoStatus(status: string): SmsDeliveryStatus {
  switch (status.trim().toUpperCase()) {
    case 'DELIVRD':
    case 'DELIVERED':
      return 'DELIVERED';
    case 'UNDELIV':
    case 'UNDELIVERED':
    case 'EXPIRED':
    case 'DELETED':
      return 'UNDELIVERED';
    case 'REJECTD':
    case 'REJECTED':
    case 'FAILED':
      return 'FAILED';
    case 'ACCEPTD':
    case 'ACCEPTED':
    case 'ENROUTE':
    case 'SENT':
      return 'SENT';
    default:
      return 'UNKNOWN';
  }
}

// ---------------------------------------------------------------------------------------------------
// Twilio request signatures (docs/integrations/messaging.md §2.5.8)
// ---------------------------------------------------------------------------------------------------

/** Form parameters as parsed by @fastify/formbody (repeated keys become arrays). */
export type FormParams = Record<string, string | string[] | undefined>;

/**
 * Twilio's signature: HMAC-SHA1 (key = Auth Token) over the full URL followed by every POST parameter
 * sorted by name, each appended as name + value (repeated parameters: unique values, sorted), Base64.
 */
export function computeTwilioSignature(authToken: string, url: string, params: FormParams): string {
  let data = url;
  for (const name of Object.keys(params).sort()) {
    const raw = params[name];
    if (raw === undefined) continue;
    const values = Array.isArray(raw) ? [...new Set(raw)].sort() : [raw];
    for (const value of values) data += name + value;
  }
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** URL variants Twilio may have signed: as configured, with and without the default port. */
function urlVariants(url: string): string[] {
  const variants = new Set<string>([url]);
  try {
    const parsed = new URL(url);
    const defaultPort = parsed.protocol === 'https:' ? '443' : parsed.protocol === 'http:' ? '80' : '';
    if (defaultPort) {
      const withoutPort = new URL(url);
      withoutPort.port = '';
      variants.add(withoutPort.toString());
      if (!parsed.port) {
        // new URL() drops default ports, so build the ":443" form by hand.
        variants.add(`${parsed.protocol}//${parsed.hostname}:${defaultPort}${parsed.pathname}${parsed.search}`);
      }
    }
  } catch {
    /* keep the original only */
  }
  return [...variants];
}

/** Validates the X-Twilio-Signature header (constant-time; accepts the default-port URL variants). */
export function isValidTwilioSignature(input: { authToken: string; signature: string | undefined; url: string; params: FormParams }): boolean {
  if (!input.signature) return false;
  return urlVariants(input.url).some((candidate) => constantTimeEquals(computeTwilioSignature(input.authToken, candidate, input.params), input.signature ?? ''));
}
