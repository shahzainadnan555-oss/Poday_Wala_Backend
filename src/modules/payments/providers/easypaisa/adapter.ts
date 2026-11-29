/**
 * Easypaisa adapter - EASYPAISA method = Easypaisa Mobile Account (MA) only (docs/integrations/easypaisa.md).
 *
 * - REST v5 RSA-signed `initiate-ma-transaction` + `inquire-transaction` (v4 without RSA via
 *   EASYPAISA_API_VERSION=v4). POST /payments answers WALLET_APPROVAL at once; the initiate call (the customer
 *   gets a PIN prompt) runs in the background and is followed by one inquiry, then polling: every 5 s for
 *   3 minutes, then every 60 s until Payment.expiresAt, then a final inquiry.
 * - ONLY an authenticated inquiry can make a payment SUCCESSFUL: transactionStatus PAID + paymentMode MA +
 *   orderId/storeId/amount match (+ verified v5 signature). Initiate responses and IPNs only trigger inquiries.
 * - Never OTC: we never call initiate-otc-transaction or send OTC_PAYMENT_METHOD; paymentMode OTC or any
 *   paymentToken is rejected as cash. No refund API exists → refunds are manual (refund = null).
 */
import type { Payment } from '../../../../lib/db';
import { logger } from '../../../../lib/logger';
import { readMeta } from '../../meta';
import type { InitiateContext, PaymentProvider, ProviderResult, ProviderRuntime, WalletInput } from '../../types';
import { addMinutes, addMs, asRecord, e164ToLocal, firstStr, maskMobile, num, rupees, str } from '../../util';
import { isUnknownOutcomeError, parseJsonBody } from '../http';
import type { EasypaisaConfig } from './config';
import { buildSignedEnvelope, verifySignedEnvelope } from './crypto';

/** Whole PKR → Easypaisa rupee string with one decimal ("1500.0"); never float arithmetic. */
export function easypaisaAmount(amount: number): string {
  return `${amount}.0`;
}

/** Easypaisa amounts (number or string rupees) → paisa, compared exactly. */
export function easypaisaAmountToMinor(value: unknown): number | null {
  const n = num(value);
  return n === null ? null : Math.round(n * 100);
}

/** User-safe mapping of Easypaisa response / error codes. */
export function easypaisaFailure(code: string | null): { failureCode: string; failureMessage: string } {
  switch (code) {
    case '0011':
      return { failureCode: 'NOT_APPROVED', failureMessage: 'Payment was not approved in Easypaisa.' };
    case '0012':
      return { failureCode: 'NOT_APPROVED', failureMessage: 'Payment was not approved in time.' };
    case '0013':
      return { failureCode: 'INSUFFICIENT_BALANCE', failureMessage: 'Not enough balance in your Easypaisa account.' };
    case '0014':
      return { failureCode: 'ACCOUNT_NOT_FOUND', failureMessage: 'No Easypaisa account found for this number.' };
    case '0029':
      return { failureCode: 'LIMIT_EXCEEDED', failureMessage: 'Amount exceeds your Easypaisa account limit. Try another method.' };
    case '0002':
    case '0026':
    case '0027':
    case '0028':
      return { failureCode: 'VALIDATION', failureMessage: 'Easypaisa could not accept these payment details. Please check the number and try again.' };
    default:
      return { failureCode: 'PROVIDER_ERROR', failureMessage: 'Easypaisa could not complete this payment. Please try again or choose another method.' };
  }
}

const CUSTOMER_CODES = new Set(['0011', '0012', '0013', '0014', '0029', '0002', '0026', '0027', '0028']);
const CONFIG_CODES = new Set(['0004', '0005', '0006', '0007', '0008', '0010', '0017', '0021', '0022', '0023', '0024', '0025']);

/** Result of validating an IPN `url` parameter. */
export type IpnValidation = { ok: true; accountNum: string; orderId: string } | { ok: false; reason: string };

/**
 * Strict SSRF-safe validation of the IPN `url` (§4.2): absolute https URL, exact Easypaisa host for the
 * environment, no userinfo, default port, path under /easypay-service/rest/, ending in /{accountNum}/{orderId}
 * with our account number. We never fetch the URL: the decision comes from our own authenticated inquiry.
 */
export function validateEasypaisaIpnUrl(raw: unknown, config: Pick<EasypaisaConfig, 'ipnHost' | 'ipnPathPrefix' | 'ipnAllowHttp' | 'accountNum'>): IpnValidation {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return { ok: false, reason: 'missing url' };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'not an absolute URL' };
  }
  if (url.protocol !== 'https:' && !(config.ipnAllowHttp && url.protocol === 'http:')) return { ok: false, reason: 'protocol not allowed' };
  if (url.username || url.password) return { ok: false, reason: 'userinfo not allowed' };
  if (url.host !== config.ipnHost) return { ok: false, reason: 'host not allowed' };
  if (!url.pathname.startsWith(config.ipnPathPrefix)) return { ok: false, reason: 'path not allowed' };
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length < 2) return { ok: false, reason: 'missing account/order' };
  let accountNum: string;
  let orderId: string;
  try {
    accountNum = decodeURIComponent(segments[segments.length - 2] as string);
    orderId = decodeURIComponent(segments[segments.length - 1] as string);
  } catch {
    return { ok: false, reason: 'bad encoding' };
  }
  if (accountNum !== config.accountNum) return { ok: false, reason: 'account mismatch' };
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(orderId)) return { ok: false, reason: 'bad order id' };
  return { ok: true, accountNum, orderId };
}

/** Easypaisa adapter for the EASYPAISA method. */
export function createEasypaisaAdapter(runtime: ProviderRuntime<EasypaisaConfig | null>): PaymentProvider {
  const config = (): EasypaisaConfig => {
    if (!runtime.config) throw new Error('Easypaisa is not configured');
    return runtime.config;
  };

  function headers(cfg: EasypaisaConfig): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json',
      credentials: Buffer.from(`${cfg.username}:${cfg.password}`, 'utf8').toString('base64'),
    };
  }

  /** Sends a request (v5 signed / v4 plain) and returns the verified response object. */
  async function call(path: string, request: Record<string, string>, timeoutMs: number): Promise<{ verified: boolean; response: Record<string, unknown> | null; raw: string }> {
    const cfg = config();
    let body: string;
    if (cfg.apiVersion === 'v5') {
      if (!cfg.merchantPrivateKey) throw new Error('Easypaisa v5 needs EASYPAISA_MERCHANT_PRIVATE_KEY');
      body = buildSignedEnvelope(request, cfg.merchantPrivateKey).body;
    } else {
      body = JSON.stringify(request);
    }
    const res = await runtime.transport({ method: 'POST', url: `${cfg.baseUrl}/easypay-service/rest/${cfg.apiVersion}/${path}`, headers: headers(cfg), body, timeoutMs });
    if (cfg.apiVersion === 'v5') {
      if (!cfg.easypaisaPublicKey) return { verified: false, response: null, raw: res.text };
      const check = verifySignedEnvelope(res.text, cfg.easypaisaPublicKey);
      if (!check.verified && check.response) logger.warn({ provider: 'easypaisa', path }, 'Easypaisa response signature did not verify');
      return { verified: check.verified, response: check.response, raw: res.text };
    }
    // v4 has no message signature: the TLS channel + Credentials header authenticate our own call.
    const parsed = asRecord(parseJsonBody(res.text));
    return { verified: parsed !== null && res.status >= 200 && res.status < 300, response: parsed, raw: res.text };
  }

  function interpretInquiry(payment: Payment, verified: boolean, response: Record<string, unknown> | null): ProviderResult {
    const cfg = config();
    if (!response) return { status: 'UNKNOWN', verified: false, event: { kind: 'INQUIRY', payload: { error: 'non-JSON or unsigned response' } } };
    const code = str(response.responseCode)?.trim() ?? null;
    const orderId = str(response.orderId)?.trim() ?? null;
    const storeId = str(response.storeId);
    const txnStatus = str(response.transactionStatus)?.toUpperCase() ?? null;
    const mode = str(response.paymentMode)?.toUpperCase() ?? null;
    const token = str(response.paymentToken);
    const event = {
      kind: 'INQUIRY' as const,
      dedupeKey: `easypaisa:inquiry:${orderId ?? payment.ref}:${code ?? '-'}:${txnStatus ?? '-'}:${mode ?? '-'}`,
      payload: response,
      signatureValid: cfg.apiVersion === 'v5' ? verified : null,
    };
    const common = {
      amountMinor: easypaisaAmountToMinor(response.transactionAmount),
      currency: 'PKR', // Easypaisa has no currency field; PKR is implicit.
      reportedRef: orderId === null ? null : storeId !== null && storeId !== cfg.storeId ? `${orderId}@store:${storeId}` : orderId,
      instrument: mode,
      providerTxnId: firstStr(response, 'transactionId'),
      responseCode: code,
      responseMessage: firstStr(response, 'responseDesc'),
      metadata: { transactionStatus: txnStatus, paymentMode: mode, errorCode: firstStr(response, 'errorCode'), errorReason: firstStr(response, 'errorReason') },
      event,
    } satisfies Partial<ProviderResult>;
    if (!verified) return { ...common, status: 'UNKNOWN', verified: false };
    if (code === '0003') return { ...common, status: 'PENDING', verified: true };
    if (code !== '0000') {
      if (code && CONFIG_CODES.has(code)) logger.error({ provider: 'easypaisa', code }, 'Easypaisa inquiry rejected (configuration error)');
      return { ...common, status: 'UNKNOWN', verified: true };
    }
    if (mode === 'OTC' || token) {
      return {
        ...common,
        status: 'FAILED',
        verified: true,
        cash: true,
        failureCode: 'CASH_METHOD_REJECTED',
        failureMessage: 'Only digital payments are accepted. Our team will review this payment.',
        terminal: true,
      };
    }
    switch (txnStatus) {
      case 'PAID':
        // SUCCESSFUL only for Mobile Account payments (paymentMode MA); anything else goes to finance review.
        return { ...common, status: 'SUCCEEDED', verified: true, instrumentRejected: mode !== 'MA', terminal: true };
      case 'PENDING':
        return { ...common, status: readMeta(payment).walletInit === 'SENT' ? 'PROCESSING' : 'PENDING', verified: true };
      case 'FAILED': {
        const failure = easypaisaFailure(firstStr(response, 'errorCode'));
        return { ...common, status: 'FAILED', verified: true, ...failure, terminal: true };
      }
      case 'EXPIRED':
        return { ...common, status: 'EXPIRED', verified: true, failureCode: 'PAYMENT_EXPIRED', failureMessage: 'The Easypaisa request expired before it was approved.', terminal: true };
      case 'BLOCKED':
        return { ...common, status: 'FAILED', verified: true, failureCode: 'BLOCKED', failureMessage: 'Easypaisa blocked this payment. Please contact Easypaisa or use another method.', terminal: true };
      case 'REVERSED':
        return { ...common, status: 'REVERSED', verified: true, terminal: true };
      default:
        logger.warn({ provider: 'easypaisa', txnStatus }, 'Unknown Easypaisa transactionStatus');
        return { ...common, status: 'UNKNOWN', verified: true };
    }
  }

  async function inquire(payment: Payment): Promise<ProviderResult> {
    const cfg = config();
    try {
      const { verified, response } = await call('inquire-transaction', { orderId: payment.ref, storeId: cfg.storeId, accountNum: cfg.accountNum }, Math.min(cfg.apiTimeoutMs, 20_000));
      return interpretInquiry(payment, verified, response);
    } catch (error) {
      if (isUnknownOutcomeError(error)) return { status: 'UNKNOWN', verified: false, event: { kind: 'INQUIRY', payload: { error: 'timeout or network error' } } };
      throw error;
    }
  }

  async function runDeferredWallet(payment: Payment, wallet: WalletInput, payer: InitiateContext['payer']): Promise<ProviderResult[]> {
    const cfg = config();
    const request: Record<string, string> = {
      orderId: payment.ref,
      storeId: cfg.storeId,
      transactionAmount: easypaisaAmount(payment.amount),
      transactionType: 'MA',
      mobileAccountNo: e164ToLocal(wallet.mobileNumber),
      emailAddress: payer.email && payer.emailVerified ? payer.email : cfg.fallbackEmail,
      optional1: payment.id,
      optional2: payment.purpose,
    };
    const results: ProviderResult[] = [];
    try {
      const { verified, response } = await call('initiate-ma-transaction', request, cfg.apiTimeoutMs);
      const code = response ? str(response.responseCode)?.trim() ?? null : null;
      const event = { kind: 'INITIATE_RESPONSE' as const, payload: { request, response: response ?? { error: 'non-JSON or unsigned response' } }, signatureValid: cfg.apiVersion === 'v5' ? verified : null };
      if (verified && code && CUSTOMER_CODES.has(code)) {
        results.push({ status: 'FAILED', verified: true, responseCode: code, ...easypaisaFailure(code), terminal: true, event });
      } else {
        if (code && CONFIG_CODES.has(code)) logger.error({ provider: 'easypaisa', code }, 'Easypaisa rejected the initiate request (configuration error)');
        // Initiate responses never prove payment: record the transaction id, then inquire.
        results.push({ status: 'PROCESSING', verified, providerTxnId: response ? firstStr(response, 'transactionId') : null, responseCode: code, event });
      }
    } catch (error) {
      if (!isUnknownOutcomeError(error)) throw error;
      results.push({ status: 'PROCESSING', verified: true, event: { kind: 'INITIATE_RESPONSE', payload: { request, error: 'timeout or network error' } } });
    }
    const last = results[results.length - 1];
    if (last && last.status !== 'FAILED') results.push(await inquire(payment));
    return results;
  }

  return {
    key: 'easypaisa',
    method: 'EASYPAISA',
    simulated: runtime.simulated,
    label: 'Easypaisa',
    isConfigured: () => runtime.config !== null,
    providerRefFor: () => null,
    minInquiryIntervalMs: 5_000,
    validateRequest({ wallet }) {
      if (!wallet?.mobileNumber) return { field: 'wallet.mobileNumber', message: 'Enter your Easypaisa mobile number.' };
      return null;
    },
    async initiate(payment, ctx) {
      if (!ctx.wallet) throw new Error('wallet details are required');
      const masked = maskMobile(ctx.wallet.mobileNumber);
      return {
        nextAction: {
          type: 'WALLET_APPROVAL',
          message: `Approve ${rupees(payment.amount)} in your Easypaisa app when the PIN prompt appears${masked ? ` on ${masked}` : ''}. Keep your phone unlocked.`,
          expiresAt: payment.expiresAt?.toISOString() ?? null,
        },
        metadata: { apiVersion: runtime.config?.apiVersion ?? 'v5' },
        deferredWallet: ctx.wallet,
      };
    },
    runDeferredWallet,
    inquire,
    canInquire: (payment) => readMeta(payment).walletInit === 'SENT',
    refund: null,
    nextInquiryAt(payment, now) {
      const meta = readMeta(payment);
      if (meta.walletInit !== 'SENT') return null;
      const sentAt = meta.walletSentAt ? new Date(meta.walletSentAt) : payment.createdAt;
      const expires = payment.expiresAt ?? addMinutes(sentAt, 30);
      if (now < addMinutes(sentAt, 3)) return addMs(now, 5_000);
      if (now < expires) return new Date(Math.min(addMs(now, 60_000).getTime(), expires.getTime()));
      return null;
    },
    expiryDeadline(payment) {
      return addMinutes(payment.expiresAt ?? payment.createdAt, 1);
    },
    lateCheckAt(payment, now) {
      if (readMeta(payment).walletInit !== 'SENT') return null;
      const until = addMs(payment.createdAt, 24 * 3_600_000);
      return now < until ? addMinutes(now, runtime.simulated ? 1 : 60) : null;
    },
  };
}
