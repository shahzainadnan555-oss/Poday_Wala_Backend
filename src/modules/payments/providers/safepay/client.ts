/**
 * Safepay REST client (docs/integrations/cards-raast.md §2.3 endpoints E1-E7). We call the REST endpoints with
 * our transport instead of the SDK (§10 P28). Server-side calls authenticate with X-SFPY-MERCHANT-SECRET;
 * Raast order actions use the short-lived time-based token (Bearer TBT). TBTs are never stored or logged.
 */
import { providerError } from '../../../../lib/errors';
import { asRecord, firstStr, num } from '../../util';
import { parseJsonBody, type HttpTransport } from '../http';
import type { SafepayConfig } from './config';

/** A Safepay API answer (envelope `{ data, status }`). */
export interface SafepayResponse {
  httpStatus: number;
  data: Record<string, unknown> | null;
  /** Tracker object (`data.tracker`, or `data` itself for the reporter shape). */
  tracker: Record<string, unknown> | null;
  errors: string[];
  raw: unknown;
}

function envelope(httpStatus: number, text: string): SafepayResponse {
  const raw = parseJsonBody(text);
  const root = asRecord(raw);
  const data = asRecord(root?.data);
  const status = asRecord(root?.status);
  const errors = Array.isArray(status?.errors) ? status.errors.map((e) => String(e)) : typeof root?.error === 'string' ? [root.error] : [];
  return { httpStatus, data, tracker: asRecord(data?.tracker) ?? (data && typeof data.token === 'string' ? data : null), errors, raw };
}

/** Minimal Safepay client bound to a config + transport. */
export function safepayClient(config: SafepayConfig, transport: HttpTransport) {
  const base = config.apiBaseUrl;
  const secretHeaders = { 'content-type': 'application/json', accept: 'application/json', 'x-sfpy-merchant-secret': config.secretKey };

  async function send(method: 'GET' | 'POST', path: string, headers: Record<string, string>, body?: unknown): Promise<SafepayResponse> {
    const res = await transport({ method, url: `${base}${path}`, headers, body: body === undefined ? undefined : JSON.stringify(body), timeoutMs: config.httpTimeoutMs });
    return envelope(res.status, res.text);
  }

  return {
    /** E1 - create a tracker (payment session). Amount in paisa; metadata carries our ref (no PII). */
    async createTracker(input: { intent: string; amountMinor: number; ref: string; paymentId: string }): Promise<SafepayResponse> {
      return send('POST', '/order/payments/v3/', secretHeaders, {
        merchant_api_key: config.apiKey,
        intent: input.intent,
        mode: 'payment',
        entry_mode: 'raw',
        currency: 'PKR',
        amount: input.amountMinor,
        metadata: { order_id: input.ref, payment_id: input.paymentId },
      });
    },

    /** E2 - mint a time-based token (TBT). */
    async mintTbt(): Promise<string> {
      const res = await send('POST', '/client/passport/v1/token', secretHeaders, {});
      const root = asRecord(res.raw);
      const tbt = typeof root?.data === 'string' ? root.data : null;
      if (res.httpStatus >= 300 || !tbt) throw providerError('Card checkout is unavailable right now. Please try again shortly.', { provider: 'safepay', step: 'tbt' });
      return tbt;
    },

    /** E4 - order action with a TBT (Raast DYNAMIC_QR / RTP initiation). */
    async orderAction(tracker: string, tbt: string, body: Record<string, unknown>, client: { ip?: string | null; userAgent?: string | null }): Promise<SafepayResponse> {
      const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${tbt}` };
      if (client.ip) headers['x-sfpy-ip-address'] = client.ip;
      if (client.userAgent) headers['x-sfpy-user-agent'] = client.userAgent.slice(0, 300);
      return send('POST', `/order/payments/v3/${encodeURIComponent(tracker)}`, headers, body);
    },

    /** E5 - lightweight status (tracker + current raast_payment). 404 = unknown tracker. */
    async status(tracker: string): Promise<SafepayResponse> {
      return send('GET', `/order/payments/v3/${encodeURIComponent(tracker)}/status`, { accept: 'application/json', 'x-sfpy-merchant-secret': config.secretKey });
    },

    /** E6 - full tracker (fees) - best effort, used once after success. */
    async reporter(tracker: string): Promise<{ feeMinor: number | null }> {
      const res = await send('GET', `/reporter/api/v1/payments/${encodeURIComponent(tracker)}`, { accept: 'application/json', 'x-sfpy-merchant-secret': config.secretKey });
      const charge = asRecord(res.data?.charge);
      const fee = num(asRecord(charge?.fees)?.amount);
      const tax = num(asRecord(charge?.tax)?.amount);
      return { feeMinor: fee === null ? null : fee + (tax ?? 0) };
    },

    /** E7 - full or partial refund (paisa). */
    async refund(tracker: string, amountMinor: number): Promise<SafepayResponse> {
      return send('POST', `/order/payments/v3/${encodeURIComponent(tracker)}/refund`, secretHeaders, { currency: 'PKR', amount: amountMinor });
    },

    /** Hosted checkout URL (E3); every value URL-encoded (the TBT contains "="). */
    checkoutUrl(params: { tracker: string; tbt: string; redirectUrl: string; cancelUrl: string }): string {
      const query = [
        ['environment', config.env],
        ['tracker', params.tracker],
        ['tbt', params.tbt],
        ['source', 'hosted'],
        ['redirect_url', params.redirectUrl],
        ['cancel_url', params.cancelUrl],
      ]
        .map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`)
        .join('&');
      return `${config.checkoutBaseUrl}?${query}`;
    },
  };
}

/** Reads `data.tracker.state ?? data.state`. */
export function trackerState(res: SafepayResponse): string | null {
  return firstStr(res.tracker, 'state') ?? firstStr(res.data, 'state');
}

/** Reads purchase totals (quote amount) of a tracker. */
export function trackerQuote(tracker: Record<string, unknown> | null): { amountMinor: number | null; currency: string | null } {
  const quote = asRecord(asRecord(tracker?.purchase_totals)?.quote_amount);
  return { amountMinor: num(quote?.amount), currency: firstStr(quote, 'currency') };
}

/** Reads metadata.order_id in both shapes ({key: "value"} and {key: {value}}). */
export function trackerOrderId(tracker: Record<string, unknown> | null): string | null {
  const meta = asRecord(tracker?.metadata);
  const entry = meta?.order_id;
  return typeof entry === 'string' ? entry : firstStr(asRecord(entry), 'value');
}
