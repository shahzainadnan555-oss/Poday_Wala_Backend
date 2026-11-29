/**
 * CARD via Safepay Express Checkout (hosted page; docs/integrations/cards-raast.md §3).
 *
 * initiate → E1 tracker (stored as Payment.providerTxnId) → nextAction REDIRECT /pay/launch/:id?t=…
 * /pay/launch → mint a FRESH TBT (E2) on every hit → 302 to Safepay's hosted checkout (E3). Card data never
 * touches our servers. Webhooks (X-SFPY-SIGNATURE) and browser returns only trigger the E5 status inquiry,
 * which is the source of truth. Refunds via E7 up to 90 days; after that refunds are manual.
 */
import { logger } from '../../../../lib/logger';
import { providerError, providerNotConfigured } from '../../../../lib/errors';
import type { Payment } from '../../../../lib/db';
import { apiUrl } from '../../config';
import { readMeta } from '../../meta';
import type { PaymentProvider, ProviderResult, ProviderRuntime, RefundOutcome } from '../../types';
import { METHOD_LABELS } from '../../types';
import { addMinutes, addMs, asRecord, firstStr, rupees } from '../../util';
import { isUnknownOutcomeError } from '../http';
import { safepayClient, trackerOrderId, trackerQuote, trackerState, type SafepayResponse } from './client';
import type { SafepayConfig } from './config';

const CARD_INTENTS = new Set(['CYBERSOURCE', 'MPGS']);
const OTHER_DIGITAL_INTENTS = new Set(['PAYFAST', 'RAAST']);
const CASH_LIKE = /cash|otc|cod|voucher|counter/i;

/** Maps a Safepay status response (card tracker) to a provider result (§3.6). */
export function interpretSafepayCardStatus(res: SafepayResponse, payment: Payment, config: SafepayConfig, eventKind: ProviderResult['event']['kind'] = 'INQUIRY'): ProviderResult {
  const tracker = res.tracker;
  const token = firstStr(tracker, 'token');
  const state = trackerState(res);
  const intent = firstStr(tracker, 'intent');
  const environment = firstStr(tracker, 'environment');
  const quote = trackerQuote(tracker);
  const orderId = trackerOrderId(tracker);
  const event = { kind: eventKind, dedupeKey: `safepay:inquiry:${token ?? payment.providerTxnId ?? '-'}:${state ?? '-'}:-`, payload: res.raw };
  if (res.httpStatus === 404) {
    logger.error({ provider: 'safepay', paymentId: payment.id }, 'Safepay does not know this tracker');
    return { status: 'UNKNOWN', verified: false, event: { ...event, dedupeKey: null } };
  }
  if (res.httpStatus >= 300 || !tracker || !state) return { status: 'UNKNOWN', verified: false, event: { ...event, dedupeKey: null } };
  if (environment && environment !== config.env) {
    logger.error({ provider: 'safepay', environment, expected: config.env }, 'Safepay tracker environment mismatch - ignored');
    return { status: 'UNKNOWN', verified: false, event };
  }
  const trackerMatches = token !== null && token === payment.providerTxnId;
  const common = {
    amountMinor: quote.amountMinor,
    currency: quote.currency,
    reportedRef: trackerMatches ? orderId ?? payment.ref : `tracker:${token ?? '-'}`,
    instrument: intent,
    providerTxnId: token,
    responseCode: state,
    metadata: { tracker: token, state, intent, environment },
    event,
  } satisfies Partial<ProviderResult>;
  switch (state) {
    case 'TRACKER_STARTED':
      return { ...common, status: 'PENDING', verified: true };
    case 'TRACKER_ENROLLED':
    case 'TRACKER_AUTHORIZED':
      return { ...common, status: 'PROCESSING', verified: true };
    case 'TRACKER_ENDED': {
      if (intent && CASH_LIKE.test(intent)) {
        return { ...common, status: 'FAILED', verified: true, cash: true, failureCode: 'CASH_METHOD_REJECTED', failureMessage: 'Only digital payments are accepted. Our team will review this payment.', terminal: true };
      }
      if (intent && !CARD_INTENTS.has(intent) && !OTHER_DIGITAL_INTENTS.has(intent)) {
        logger.error({ provider: 'safepay', intent }, 'Unknown Safepay intent on a paid tracker - not treated as success');
        return { ...common, status: 'UNKNOWN', verified: true };
      }
      return { ...common, status: 'SUCCEEDED', verified: true, unexpectedInstrument: intent !== null && !CARD_INTENTS.has(intent), terminal: true };
    }
    case 'TRACKER_CANCELLED':
      return { ...common, status: 'CANCELLED', verified: true, failureCode: 'CANCELLED_BY_USER', failureMessage: 'You cancelled the card payment.', terminal: true };
    case 'TRACKER_EXPIRED':
      return { ...common, status: 'EXPIRED', verified: true, failureCode: 'PAYMENT_EXPIRED', failureMessage: 'The card checkout expired.', terminal: true };
    case 'TRACKER_REVERSED':
    case 'TRACKER_VOIDED':
    case 'TRACKER_REFUNDED':
    case 'TRACKER_PARTIAL_REFUND':
      return { ...common, status: 'REVERSED', verified: true, terminal: true };
    default:
      logger.warn({ provider: 'safepay', state }, 'Unhandled Safepay tracker state');
      return { ...common, status: 'UNKNOWN', verified: true };
  }
}

/** CARD adapter on Safepay. */
export function createSafepayCardAdapter(runtime: ProviderRuntime<SafepayConfig | null>): PaymentProvider {
  const config = (): SafepayConfig => {
    if (!runtime.config) throw new Error('Safepay is not configured');
    return runtime.config;
  };
  const client = () => safepayClient(config(), runtime.transport);

  async function inquire(payment: Payment): Promise<ProviderResult> {
    if (!payment.providerTxnId) return { status: 'UNKNOWN', verified: false, event: { kind: 'INQUIRY', payload: { error: 'no tracker yet' } } };
    try {
      const res = await client().status(payment.providerTxnId);
      const result = interpretSafepayCardStatus(res, payment, config());
      if (result.status === 'SUCCEEDED' && result.verified) {
        try {
          const { feeMinor } = await client().reporter(payment.providerTxnId);
          if (feeMinor !== null) result.gatewayFee = Math.round(feeMinor / 100);
        } catch {
          /* fees are best effort; reconciliation imports them later */
        }
      }
      return result;
    } catch (error) {
      if (isUnknownOutcomeError(error)) return { status: 'UNKNOWN', verified: false, event: { kind: 'INQUIRY', payload: { error: 'timeout or network error' } } };
      throw error;
    }
  }

  async function refund(payment: Payment, amount: number): Promise<RefundOutcome> {
    if (!payment.providerTxnId) return { status: 'MANUAL_REQUIRED', message: 'No Safepay tracker is linked to this payment.' };
    const paidAt = payment.paidAt ?? payment.createdAt;
    if (Date.now() - paidAt.getTime() > 90 * 24 * 3_600_000) {
      return { status: 'MANUAL_REQUIRED', message: 'Safepay card refunds are only possible within 90 days; refund by bank transfer instead.' };
    }
    const events: RefundOutcome['events'] = [{ kind: 'REFUND_REQUEST', payload: { tracker: payment.providerTxnId, amount: amount * 100, currency: 'PKR' } }];
    try {
      const res = await client().refund(payment.providerTxnId, amount * 100);
      events.push({ kind: 'REFUND_RESPONSE', payload: res.raw });
      const state = trackerState(res);
      if (res.httpStatus >= 200 && res.httpStatus < 300 && (state === 'TRACKER_REFUNDED' || state === 'TRACKER_PARTIAL_REFUND')) {
        return { status: 'COMPLETED', providerRefundId: null, events };
      }
      return { status: 'FAILED', message: res.errors[0] ?? 'Safepay refused the refund.', events };
    } catch (error) {
      if (isUnknownOutcomeError(error)) {
        events.push({ kind: 'REFUND_RESPONSE', payload: { error: 'timeout or network error' }, processingError: 'UNKNOWN_OUTCOME' });
        return { status: 'PROCESSING', message: 'Safepay did not answer; check the Safepay dashboard before retrying.', events };
      }
      throw error;
    }
  }

  const launchDeadline = (payment: Payment) => {
    const last = readMeta(payment).lastLaunchAt;
    const expires = payment.expiresAt ?? payment.createdAt;
    if (!last) return expires;
    const tbtWindow = addMinutes(new Date(last), runtime.simulated ? 5 : 65);
    return tbtWindow > expires ? tbtWindow : expires;
  };

  return {
    key: 'safepay',
    method: 'CARD',
    simulated: runtime.simulated,
    label: METHOD_LABELS.CARD,
    isConfigured: () => runtime.config !== null,
    providerRefFor: () => null,
    minInquiryIntervalMs: 5_000,
    validateRequest({ amount }) {
      const max = runtime.config?.cardMaxAmountPkr ?? null;
      if (max !== null && amount > max) {
        return { code: 'AMOUNT_ABOVE_METHOD_LIMIT', message: `Card payments are limited to ${rupees(max)} per transaction. Please use Raast or pay by milestone.` };
      }
      return null;
    },
    async initiate(payment) {
      const cfg = config();
      const request = { intent: cfg.cardIntent, amountMinor: payment.amount * 100, ref: payment.ref, paymentId: payment.id };
      let res: SafepayResponse;
      try {
        res = await client().createTracker(request);
      } catch (error) {
        if (isUnknownOutcomeError(error)) throw providerError('Card checkout is unavailable right now. Please try again shortly.', { provider: 'safepay' }, error);
        throw error;
      }
      const token = firstStr(res.tracker, 'token');
      const capabilities = asRecord(res.data?.capabilities);
      const environment = firstStr(res.tracker, 'environment');
      if (res.httpStatus >= 300 || !token) throw providerError('Card checkout is unavailable right now. Please try again shortly.', { provider: 'safepay' });
      if (environment && environment !== cfg.env) throw providerError('Card checkout is misconfigured. Please try another method.', { provider: 'safepay' });
      if (capabilities && capabilities[cfg.cardIntent] === false) throw providerNotConfigured('Card payments are unavailable right now. Please try another method.');
      return {
        nextAction: { type: 'REDIRECT', target: 'LAUNCH' },
        providerTxnId: token,
        metadata: { tracker: token, environment: environment ?? cfg.env, intent: cfg.cardIntent },
        events: [
          { kind: 'INITIATE_REQUEST', payload: request },
          { kind: 'INITIATE_RESPONSE', payload: res.raw },
        ],
      };
    },
    async launch(payment) {
      if (!payment.providerTxnId) throw providerError('This card checkout is no longer available. Please start again.');
      const c = client();
      const tbt = await c.mintTbt();
      return {
        kind: 'redirect',
        url: c.checkoutUrl({
          tracker: payment.providerTxnId,
          tbt,
          redirectUrl: apiUrl(`/pay/return/${payment.id}`),
          cancelUrl: apiUrl(`/pay/return/${payment.id}/cancelled`),
        }),
      };
    },
    inquire,
    canInquire: (payment) => Boolean(payment.providerTxnId),
    refund,
    nextInquiryAt(payment, now) {
      if (!readMeta(payment).lastLaunchAt) return null;
      const deadline = launchDeadline(payment);
      if (now > deadline) return null;
      return addMs(now, runtime.simulated ? 10_000 : 60_000);
    },
    expiryDeadline: (payment) => launchDeadline(payment),
    lateCheckAt(payment, now) {
      const last = readMeta(payment).lastLaunchAt;
      if (!last) return null;
      const until = addMinutes(new Date(last), 120);
      return now < until ? addMinutes(now, runtime.simulated ? 1 : 10) : null;
    },
  };
}
