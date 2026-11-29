/**
 * RAAST method adapter: maps the provider-agnostic {@link RaastProvider} onto the common PaymentProvider
 * interface (docs/integrations/cards-raast.md §5.2 rule 3):
 *   DYNAMIC_QR → nextAction QR { qrPayload, expiresAt } · RTP_NOW → nextAction WALLET_APPROVAL
 *   getStatus → inquire · refund === null → manual refunds.
 * With `wallet.mobileNumber` the customer gets a Request-to-Pay in their bank/wallet app (preferred on
 * mobile); without it we show a dynamic QR. No Raast webhook is documented, so status comes from polling.
 */
import type { Payment } from '../../../../lib/db';
import { logger } from '../../../../lib/logger';
import { readMeta } from '../../meta';
import type { PaymentProvider, ProviderResult, ProviderStatus } from '../../types';
import { addMinutes, addMs, asRecord, rupees } from '../../util';
import { raastUnavailable, RaastUnavailableError } from './safepay';
import type { RaastProvider, RaastStatus } from './types';

/** Options of the RAAST adapter. */
export interface RaastAdapterOptions {
  provider: RaastProvider;
  /** Adapter key stored in Payment.provider (the Raast provider's key). */
  key: 'safepay';
  simulated: boolean;
  expiryMinutes: number;
  maxAmountPkr: number | null;
  /** Called when the provider reports Raast unavailable (auto-disable for a while). */
  onUnavailable?: () => void;
}

const STATUS_MAP: Record<RaastStatus, ProviderStatus> = {
  PENDING: 'PENDING',
  PROCESSING: 'PROCESSING',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  EXPIRED: 'EXPIRED',
  REVERSED: 'REVERSED',
  REFUNDED: 'REVERSED',
  PARTIALLY_REFUNDED: 'REVERSED',
  UNKNOWN: 'UNKNOWN',
};

function raastExpiresAt(payment: Payment): Date | null {
  const value = asRecord(readMeta(payment).safepay?.raast)?.expiresAt;
  return typeof value === 'string' ? new Date(value) : null;
}

/** RAAST adapter. */
export function createRaastAdapter(options: RaastAdapterOptions): PaymentProvider {
  const { provider } = options;

  async function inquire(payment: Payment): Promise<ProviderResult> {
    if (!payment.providerTxnId) return { status: 'UNKNOWN', verified: false, event: { kind: 'INQUIRY', payload: { error: 'no tracker yet' } } };
    const result = await provider.getStatus({ providerRef: payment.providerTxnId, paymentRef: payment.ref });
    const status = STATUS_MAP[result.status];
    const cash = result.instrument !== null && /cash|otc|cod|voucher|counter/i.test(result.instrument);
    const base: ProviderResult = {
      status: cash ? 'FAILED' : status,
      verified: result.authentic,
      amountMinor: result.amountMinor,
      currency: result.currency,
      reportedRef: result.reportedRef,
      instrument: result.instrument,
      providerTxnId: result.providerTxnId,
      responseCode: result.rawStatus,
      metadata: { raastStatus: result.rawStatus, failureCode: result.failureCode },
      terminal: ['SUCCEEDED', 'FAILED', 'EXPIRED', 'REVERSED'].includes(status),
      event: { kind: 'INQUIRY', dedupeKey: result.authentic ? `${options.key}:inquiry:${payment.providerTxnId}:${result.rawStatus}:${result.failureCode ?? '-'}` : null, payload: result.raw },
    };
    if (cash) {
      return { ...base, cash: true, failureCode: 'CASH_METHOD_REJECTED', failureMessage: 'Only digital payments are accepted. Our team will review this payment.', terminal: true };
    }
    if (status === 'SUCCEEDED' && result.instrument !== null && result.instrument !== 'RAAST') base.unexpectedInstrument = true;
    if (status === 'FAILED') {
      base.failureCode = `RAAST_${result.rawStatus}`;
      base.failureMessage =
        result.failureCode === 'invalid_identifier'
          ? 'This number is not registered for Raast. Create a Raast ID in your bank app, or pay with the QR code.'
          : result.rawStatus === 'REJECTED' || result.rawStatus === 'CANCELLED'
            ? 'The Raast payment request was declined in your bank app.'
            : 'The Raast payment did not go through. Please try again or choose another method.';
    }
    if (status === 'EXPIRED') {
      base.failureCode = 'PAYMENT_EXPIRED';
      base.failureMessage = 'The Raast request expired before it was paid.';
    }
    return base;
  }

  return {
    key: options.key,
    method: 'RAAST',
    simulated: options.simulated,
    label: 'Raast',
    isConfigured: () => provider.isConfigured(),
    providerRefFor: () => null,
    minInquiryIntervalMs: 5_000,
    validateRequest({ amount }) {
      if (options.maxAmountPkr !== null && amount > options.maxAmountPkr) {
        return { code: 'AMOUNT_ABOVE_METHOD_LIMIT', message: `Raast payments are limited to ${rupees(options.maxAmountPkr)} here. Please pay by milestone or use another method.` };
      }
      return null;
    },
    async initiate(payment, ctx) {
      const flow = ctx.wallet?.mobileNumber ? 'RTP_NOW' : 'DYNAMIC_QR';
      const minutesLeft = payment.expiresAt ? Math.floor((payment.expiresAt.getTime() - Date.now()) / 60_000) - 1 : options.expiryMinutes;
      try {
        const started = await provider.initiate({
          payment: { id: payment.id, ref: payment.ref, amountPkr: payment.amount, expiresAt: payment.expiresAt ?? addMinutes(new Date(), 30) },
          flow,
          payer: ctx.wallet?.mobileNumber ? { kind: 'RAAST_ID', mobileE164: ctx.wallet.mobileNumber } : undefined,
          expiresInMinutes: Math.max(1, Math.min(options.expiryMinutes, minutesLeft)),
          client: ctx.client,
        });
        const raastMeta = { raast: { flow: started.flow, requestId: started.attemptRef, expiresAt: started.expiresAt.toISOString() }, tracker: started.providerRef };
        const events = [{ kind: 'INITIATE_RESPONSE' as const, payload: started.raw }];
        if (started.flow === 'DYNAMIC_QR') {
          return {
            nextAction: { type: 'QR', qrPayload: started.qrPayload, expiresAt: started.expiresAt.toISOString(), isTestPayload: options.simulated },
            providerTxnId: started.providerRef,
            metadata: raastMeta,
            nextInquiryAt: addMs(new Date(), 15_000),
            events,
          };
        }
        return {
          nextAction: {
            type: 'WALLET_APPROVAL',
            message: `Approve the Raast payment request of ${rupees(payment.amount)} in your bank or wallet app. It expires at ${started.expiresAt.toLocaleTimeString('en-PK', { timeZone: 'Asia/Karachi', hour: '2-digit', minute: '2-digit' })}.`,
            expiresAt: started.expiresAt.toISOString(),
          },
          status: 'PROCESSING',
          providerTxnId: started.providerRef,
          metadata: raastMeta,
          nextInquiryAt: addMs(new Date(), 15_000),
          events,
        };
      } catch (error) {
        if (error instanceof RaastUnavailableError) {
          logger.error({ provider: options.key }, 'Raast capability is off for this account - disabling Raast for 10 minutes');
          options.onUnavailable?.();
          throw raastUnavailable();
        }
        throw error;
      }
    },
    inquire,
    canInquire: (payment) => Boolean(payment.providerTxnId),
    refund: null,
    nextInquiryAt(payment, now) {
      const raastExpiry = raastExpiresAt(payment);
      if (!raastExpiry) return null;
      return now < addMinutes(raastExpiry, 15) ? addMs(now, options.simulated ? 5_000 : 15_000) : null;
    },
    expiryDeadline(payment) {
      const raastExpiry = raastExpiresAt(payment);
      const expires = payment.expiresAt ?? payment.createdAt;
      const graced = raastExpiry ? addMinutes(raastExpiry, 2) : expires;
      return graced > expires ? graced : expires;
    },
    lateCheckAt(payment, now) {
      const raastExpiry = raastExpiresAt(payment);
      if (!raastExpiry) return null;
      // A QR stays payable until its expiry (§4.9): keep polling to catch late captures.
      return now < addMinutes(raastExpiry, 15) ? addMinutes(now, 1) : null;
    },
  };
}
