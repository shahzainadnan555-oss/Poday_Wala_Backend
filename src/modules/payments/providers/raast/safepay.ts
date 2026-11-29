/**
 * Safepay implementation of {@link RaastProvider} (docs/integrations/cards-raast.md §4, §5.3).
 *
 * initiate: E1 tracker (intent RAAST; requires capabilities.RAAST) + E2 TBT + E4 DYNAMIC_QR or RTP (payer
 * RAAST_ID = 03XXXXXXXXX). getStatus: E5, mapped with raast_payment.status (it diverges from tracker.state on
 * purpose: failed RTPs leave TRACKER_STARTED). Safepay documents no Raast webhook and no Raast refund API →
 * refund = null (manual).
 */
import { providerError, providerNotConfigured } from '../../../../lib/errors';
import { asRecord, e164ToLocal, firstStr, num } from '../../util';
import { isUnknownOutcomeError, type HttpTransport } from '../http';
import { safepayClient, trackerOrderId, trackerQuote, trackerState } from '../safepay/client';
import type { SafepayConfig } from '../safepay/config';
import type { RaastInitiateInput, RaastInitiateResult, RaastProvider, RaastStatus, RaastStatusResult } from './types';

/** Raised when the account cannot take Raast right now (capabilities.RAAST false). */
export class RaastUnavailableError extends Error {
  constructor() {
    super('Raast is not enabled for this Safepay account');
    this.name = 'RaastUnavailableError';
  }
}

function secondsToDate(value: unknown): Date | null {
  const seconds = num(asRecord(value)?.seconds ?? value);
  return seconds === null ? null : new Date(seconds * 1000);
}

/** raast_payment.status → normalized status (§4.6). */
export function mapRaastStatus(rawStatus: string | null, trackerStateValue: string | null, expiresAt: Date | null, now = new Date()): RaastStatus {
  switch (rawStatus) {
    case 'CAPTURED':
    case 'SETTLED':
      return trackerStateValue === 'TRACKER_ENDED' || trackerStateValue === null ? 'SUCCEEDED' : 'PROCESSING';
    case 'RECEIVED':
    case 'AUTHORIZED':
      return 'PROCESSING';
    case 'CANCELLED':
    case 'REJECTED':
    case 'FAILED':
      return 'FAILED';
    case 'REVERSED':
      return 'REVERSED';
    case 'REFUNDED':
      return 'REFUNDED';
    case 'PARTIALLY_REFUNDED':
      return 'PARTIALLY_REFUNDED';
    case 'INITIATED':
    case 'UNSPECIFIED':
    case null:
      if (trackerStateValue === 'TRACKER_ENDED') return 'SUCCEEDED';
      if (expiresAt && now.getTime() > expiresAt.getTime() + 2 * 60_000) return 'EXPIRED';
      return 'PENDING';
    default:
      return 'UNKNOWN';
  }
}

/** Builds the Safepay Raast provider for a config + transport. */
export function createSafepayRaastProvider(config: SafepayConfig | null, transport: HttpTransport): RaastProvider {
  const client = () => {
    if (!config) throw new Error('Safepay is not configured');
    return safepayClient(config, transport);
  };
  return {
    key: 'safepay',
    isConfigured: () => config !== null,
    supports: () => true,
    async initiate(input: RaastInitiateInput): Promise<RaastInitiateResult> {
      const c = client();
      const created = await c.createTracker({ intent: 'RAAST', amountMinor: input.payment.amountPkr * 100, ref: input.payment.ref, paymentId: input.payment.id });
      const tracker = firstStr(created.tracker, 'token');
      if (created.httpStatus >= 300 || !tracker) throw providerError('Raast is unavailable right now. Please try another method.', { provider: 'safepay' });
      const capabilities = asRecord(created.data?.capabilities);
      if (!capabilities || capabilities.RAAST !== true) throw new RaastUnavailableError();
      const tbt = await c.mintTbt();
      const expiry = Math.min(180, Math.max(1, Math.floor(input.expiresInMinutes)));
      const raast: Record<string, unknown> =
        input.flow === 'DYNAMIC_QR'
          ? { kind: 'DYNAMIC_QR', expiry_in_minutes: expiry }
          : {
              kind: 'RTP',
              payer:
                input.payer?.kind === 'IBAN'
                  ? { identifier_kind: 'IBAN', identifier: input.payer.iban }
                  : { identifier_kind: 'RAAST_ID', identifier: e164ToLocal(input.payer?.kind === 'RAAST_ID' ? input.payer.mobileE164 : '') },
              expiry_in_minutes: expiry,
            };
      const res = await c.orderAction(tracker, tbt, { intent: 'RAAST', payload: { raast } }, input.client ?? {});
      const payment = asRecord(res.tracker?.raast_payment);
      const requestId = firstStr(payment, 'request_id');
      const expiresAt = secondsToDate(payment?.expires_at) ?? new Date(Date.now() + expiry * 60_000);
      if (res.httpStatus >= 300 || !payment || !requestId) {
        const reason = res.errors[0] ?? '';
        if (/identifier/i.test(reason)) throw providerError('This number is not registered for Raast. Create a Raast ID in your bank app, or pay with the QR code.', { provider: 'safepay', code: 'invalid_identifier' });
        throw providerError('Raast is unavailable right now. Please try another method.', { provider: 'safepay' });
      }
      if (input.flow === 'DYNAMIC_QR') {
        const code = firstStr(asRecord(payment.qr_code), 'code');
        if (!code) throw providerError('Raast QR could not be created. Please try again.', { provider: 'safepay' });
        return { flow: 'DYNAMIC_QR', providerRef: tracker, attemptRef: requestId, qrPayload: code, expiresAt, raw: { create: created.raw, action: res.raw } };
      }
      return { flow: 'RTP_NOW', providerRef: tracker, attemptRef: requestId, expiresAt, raw: { create: created.raw, action: res.raw } };
    },
    async getStatus({ providerRef }): Promise<RaastStatusResult> {
      try {
        const res = await client().status(providerRef);
        const tracker = res.tracker;
        const raastPayment = asRecord(tracker?.raast_payment);
        const rawStatus = firstStr(raastPayment, 'status');
        const state = trackerState(res);
        const expiresAt = secondsToDate(raastPayment?.expires_at);
        const quote = trackerQuote(tracker);
        const token = firstStr(tracker, 'token');
        const authentic = res.httpStatus >= 200 && res.httpStatus < 300 && tracker !== null && (!config || firstStr(tracker, 'environment') === null || firstStr(tracker, 'environment') === config.env);
        return {
          status: authentic ? mapRaastStatus(rawStatus, state, expiresAt) : 'UNKNOWN',
          rawStatus: rawStatus ?? state ?? 'UNKNOWN',
          amountMinor: quote.amountMinor,
          currency: quote.currency,
          reportedRef: token === providerRef ? trackerOrderId(tracker) : `tracker:${token ?? '-'}`,
          instrument: firstStr(tracker, 'intent'),
          providerTxnId: token,
          failureCode: firstStr(raastPayment, 'failure_code'),
          expiresAt,
          authentic,
          raw: res.raw,
        };
      } catch (error) {
        if (isUnknownOutcomeError(error)) {
          return { status: 'UNKNOWN', rawStatus: 'TIMEOUT', amountMinor: null, currency: null, reportedRef: null, instrument: null, providerTxnId: null, failureCode: null, expiresAt: null, authentic: false, raw: { error: 'timeout or network error' } };
        }
        throw error;
      }
    },
    refund: null,
  };
}

/** Converts {@link RaastUnavailableError} into the API error used by the payments core. */
export function raastUnavailable(): Error {
  return providerNotConfigured('Raast is temporarily unavailable. Please choose another payment method.');
}
