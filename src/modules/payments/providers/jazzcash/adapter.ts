/**
 * JazzCash adapters (docs/integrations/jazzcash.md).
 *
 * - JAZZCASH (wallet): REST Mobile Account API v2.0 "CNIC enablement" (customer JazzCash number + last 6 CNIC
 *   digits). POST /payments answers WALLET_APPROVAL immediately; the long-running provider call (held while the
 *   customer enters the MPIN) runs in the background (runDeferredWallet). Fallbacks behind config switches:
 *   JAZZCASH_MWALLET_API_VERSION=1.1 (DoTransaction field set) and JAZZCASH_WALLET_FLOW=page (Page
 *   Redirection with pp_TxnType=MWALLET through /pay/launch).
 * - CARD (fallback acquirer, CARD_GATEWAY_PROVIDER=jazzcash): Page Redirection with pp_TxnType=MPAY.
 * - Never OTC / voucher / empty pp_TxnType. Code 124 or a non-digital pp_TxnType is rejected as cash.
 * - Success comes from: the synchronous v2.0 wallet response (our own TLS call, hash-valid, amount/ref match) or a
 *   hash-valid Status Inquiry. Browser returns and IPNs only trigger an inquiry (see ./callbacks.ts).
 */
import type { Payment, PaymentMethod } from '../../../../lib/db';
import { logger } from '../../../../lib/logger';
import { readMeta } from '../../meta';
import type { InitiateOutcome, LaunchOutcome, PaymentProvider, ProviderResult, ProviderRuntime, RefundOutcome, WalletInput } from '../../types';
import { METHOD_LABELS } from '../../types';
import { addMinutes, addMs, asciiText, asRecord, e164ToLocal, firstStr, karachiCompact, maskMobile, num, rupees } from '../../util';
import { isUnknownOutcomeError, parseJsonBody, type HttpTransport } from '../http';
import { classifyJazzcashCode, JAZZCASH_DIGITAL_TXN_TYPES, jazzcashFailure } from './codes';
import type { JazzcashConfig } from './config';
import { signJazzcashFields, verifyJazzcashHash } from './hash';

const MINUTE = 60_000;

/** "PW-PAY-7K3D9Q" → "PWPAY7K3D9Q" (pp_TxnRefNo: ≤20 chars, letters/digits/"/"/"." only). */
export function jazzcashTxnRefNo(ref: string): string {
  const compact = ref.replace(/-/g, '');
  if (!/^[A-Za-z0-9./]{1,20}$/.test(compact)) throw new RangeError(`Payment ref ${ref} cannot be used as a JazzCash pp_TxnRefNo`);
  return compact;
}

function txnRefOf(payment: Payment): string {
  return payment.providerRef ?? jazzcashTxnRefNo(payment.ref);
}

/** Fields shared by every outgoing transaction request. */
function baseFields(config: JazzcashConfig, payment: Payment, now = new Date()): Record<string, string> {
  const txnRef = txnRefOf(payment);
  const expiry = config.txnExpiryMinutes ? addMinutes(now, config.txnExpiryMinutes) : payment.expiresAt ?? addMinutes(now, 30);
  return {
    pp_Language: 'EN',
    pp_MerchantID: config.merchantId,
    pp_SubMerchantID: config.subMerchantId,
    pp_Password: config.password,
    pp_TxnRefNo: txnRef,
    pp_Amount: String(payment.amount * 100),
    pp_TxnCurrency: 'PKR',
    pp_TxnDateTime: karachiCompact(now),
    pp_BillReference: txnRef,
    pp_Description: asciiText(`Poday Wala ${txnRef}`, 200),
    pp_TxnExpiryDateTime: karachiCompact(expiry),
  };
}

/** Status-inquiry body (orchestrator v2; legacy ApplicationAPI also needs pp_Version 1.1). */
export function buildInquiryBody(config: JazzcashConfig, txnRef: string): Record<string, string> {
  const fields: Record<string, string> = { pp_TxnRefNo: txnRef, pp_MerchantID: config.merchantId, pp_Password: config.password };
  if (/\/ApplicationAPI\//i.test(config.inquiryUrl)) fields.pp_Version = '1.1';
  return signJazzcashFields(config.integritySalt, fields);
}

async function postJson(transport: HttpTransport, url: string, body: Record<string, string>, timeoutMs: number): Promise<Record<string, unknown> | null> {
  const response = await transport({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
    timeoutMs,
  });
  return asRecord(parseJsonBody(response.text));
}

function rrnOf(fields: Record<string, unknown>): string | null {
  return firstStr(fields, 'pp_RetreivalReferenceNo', 'pp_RetrievalReferenceNo');
}

/** True when a reported transaction type means cash/OTC/direct debit/unknown. */
function nonDigitalType(txnType: string | null): boolean {
  return txnType !== null && !JAZZCASH_DIGITAL_TXN_TYPES.has(txnType.toUpperCase());
}

/**
 * Interprets a transaction response/callback (wallet API response, Page Redirection return, IPN) with the
 * codes of §5.1. `trustedChannel` = our own TLS call (errors may carry an empty hash; success never may).
 */
export function interpretJazzcashTransaction(
  fields: Record<string, unknown>,
  config: JazzcashConfig,
  opts: { trustedChannel: boolean; eventKind: ProviderResult['event']['kind']; dedupePrefix: string; ip?: string | null },
): ProviderResult {
  const hashValid = verifyJazzcashHash(config.integritySalt, fields);
  const code = firstStr(fields, 'pp_ResponseCode', 'ResponseCode', 'responseCode');
  const txnRef = firstStr(fields, 'pp_TxnRefNo');
  const rrn = rrnOf(fields);
  const txnType = firstStr(fields, 'pp_TxnType');
  const amountMinor = num(fields.pp_Amount);
  const currency = firstStr(fields, 'pp_TxnCurrency');
  const klass = classifyJazzcashCode(code);
  const message = firstStr(fields, 'pp_ResponseMessage', 'ResponseMessage', 'responseMessage');
  const event = {
    kind: opts.eventKind,
    dedupeKey: `${opts.dedupePrefix}:${txnRef ?? '-'}:${code ?? '-'}:${rrn ?? '-'}`,
    payload: fields,
    signatureValid: hashValid,
    ip: opts.ip ?? null,
  };
  const common = {
    amountMinor,
    currency,
    reportedRef: txnRef,
    instrument: txnType,
    providerTxnId: rrn,
    responseCode: code,
    responseMessage: message,
    metadata: { lastCode: code, authCode: firstStr(fields, 'pp_AuthCode'), txnType, rrn },
    event,
  } satisfies Partial<ProviderResult>;
  const cash = klass === 'CASH' || nonDigitalType(txnType);
  if (cash) {
    return {
      ...common,
      status: 'FAILED',
      verified: hashValid || opts.trustedChannel,
      cash: true,
      failureCode: 'CASH_METHOD_REJECTED',
      failureMessage: 'Only digital payments are accepted. Our team will review this payment.',
      terminal: true,
    };
  }
  switch (klass) {
    case 'SUCCESS':
      // Never mark success without a valid hash, whatever the channel.
      return hashValid ? { ...common, status: 'SUCCEEDED', verified: true, currency: currency ?? 'PKR', terminal: true } : { ...common, status: 'UNKNOWN', verified: false };
    case 'PENDING':
      return { ...common, status: 'PROCESSING', verified: hashValid || opts.trustedChannel };
    case 'CUSTOMER_FAILURE': {
      const failure = jazzcashFailure(code ?? '');
      return {
        ...common,
        status: failure.failureCode === 'CANCELLED_BY_USER' ? 'CANCELLED' : 'FAILED',
        verified: hashValid || opts.trustedChannel,
        ...failure,
        terminal: true,
      };
    }
    case 'MERCHANT_ERROR':
      logger.error({ provider: 'jazzcash', code }, 'JazzCash rejected the request (merchant/configuration error)');
      return {
        ...common,
        status: 'FAILED',
        verified: hashValid || opts.trustedChannel,
        failureCode: 'PROVIDER_ERROR',
        failureMessage: 'JazzCash could not process this payment right now. Please try another method.',
        terminal: true,
      };
    case 'TRANSIENT':
    case 'NOT_FOUND':
    case 'UNKNOWN':
    default:
      // One confirming Status Inquiry decides (§5.1 "System / transient").
      return { ...common, status: 'PROCESSING', verified: hashValid || opts.trustedChannel, metadata: { ...common.metadata, transientCode: code } };
  }
}

/** Interprets a Status Inquiry response (§7). */
export function interpretJazzcashInquiry(fields: Record<string, unknown> | null, config: JazzcashConfig, payment: Payment): ProviderResult {
  if (!fields) {
    return { status: 'UNKNOWN', verified: false, event: { kind: 'INQUIRY', payload: { error: 'non-JSON response' } } };
  }
  const hashValid = verifyJazzcashHash(config.integritySalt, fields);
  const inquiryCode = firstStr(fields, 'pp_ResponseCode', 'ResponseCode', 'responseCode');
  const payCode = firstStr(fields, 'pp_PaymentResponseCode');
  const statusText = firstStr(fields, 'pp_Status');
  const txnRef = firstStr(fields, 'pp_TxnRefNo');
  const txnType = firstStr(fields, 'pp_TxnType');
  const rrn = rrnOf(fields);
  const event = {
    kind: 'INQUIRY' as const,
    dedupeKey: `jazzcash:inquiry:${txnRef ?? txnRefOf(payment)}:${inquiryCode ?? '-'}:${payCode ?? '-'}:${statusText ?? '-'}:${rrn ?? '-'}`,
    payload: fields,
    signatureValid: hashValid,
  };
  const common = {
    amountMinor: num(fields.pp_Amount),
    // The inquiry carries no currency: JazzCash transactions are created in PKR only (pp_TxnCurrency fixed).
    currency: 'PKR',
    reportedRef: txnRef,
    instrument: txnType,
    providerTxnId: rrn,
    responseCode: payCode ?? inquiryCode,
    responseMessage: firstStr(fields, 'pp_PaymentResponseMessage', 'pp_ResponseMessage'),
    metadata: { lastInquiryCode: inquiryCode, lastPaymentCode: payCode, status: statusText, txnType, rrn, settlementDate: firstStr(fields, 'pp_SettlementDate') },
    event,
  } satisfies Partial<ProviderResult>;
  if (!hashValid) {
    // Errors on our own call may carry an empty hash; they never change state.
    return { ...common, status: 'UNKNOWN', verified: false };
  }
  if (inquiryCode === '109' || payCode === '109') {
    const transient = readMeta(payment).jazzcash?.transientCode;
    if (typeof transient === 'string' && transient) {
      const failure = jazzcashFailure(transient);
      return { ...common, status: 'FAILED', verified: true, failureCode: failure.failureCode, failureMessage: failure.failureMessage, terminal: true };
    }
    return { ...common, status: 'PENDING', verified: true };
  }
  if (inquiryCode !== '000') return { ...common, status: 'UNKNOWN', verified: true };
  if (classifyJazzcashCode(payCode) === 'CASH' || nonDigitalType(txnType)) {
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
  switch (classifyJazzcashCode(payCode)) {
    case 'SUCCESS':
      if (statusText && !/^completed$/i.test(statusText)) return { ...common, status: 'PROCESSING', verified: true };
      return { ...common, status: 'SUCCEEDED', verified: true, terminal: true };
    case 'PENDING':
      return { ...common, status: 'PROCESSING', verified: true };
    case 'CUSTOMER_FAILURE':
    case 'MERCHANT_ERROR': {
      const failure = jazzcashFailure(payCode ?? '');
      return { ...common, status: failure.failureCode === 'CANCELLED_BY_USER' ? 'CANCELLED' : 'FAILED', verified: true, ...failure, terminal: true };
    }
    default:
      return { ...common, status: 'UNKNOWN', verified: true };
  }
}

function walletMessage(payment: Payment, mobile: string | null): string {
  const where = mobile ? ` sent to ${mobile}` : '';
  return `Approve ${rupees(payment.amount)} in your JazzCash app (Payment Requests) or on the USSD prompt${where}. Keep your phone unlocked.`;
}

/** Common JazzCash pieces shared by the wallet and card adapters. */
function commonAdapter(runtime: ProviderRuntime<JazzcashConfig | null>, method: PaymentMethod) {
  const config = (): JazzcashConfig => {
    if (!runtime.config) throw new Error('JazzCash is not configured');
    return runtime.config;
  };

  async function inquire(payment: Payment): Promise<ProviderResult> {
    const cfg = config();
    const body = buildInquiryBody(cfg, txnRefOf(payment));
    try {
      const fields = await postJson(runtime.transport, cfg.inquiryUrl, body, 30_000);
      return interpretJazzcashInquiry(fields, cfg, payment);
    } catch (error) {
      if (isUnknownOutcomeError(error)) return { status: 'UNKNOWN', verified: false, event: { kind: 'INQUIRY', payload: { error: 'timeout or network error' } } };
      throw error;
    }
  }

  function pageLaunch(payment: Payment, txnType: 'MWALLET' | 'MPAY'): LaunchOutcome {
    const cfg = config();
    const fields = signJazzcashFields(cfg.integritySalt, {
      pp_Version: '1.1',
      pp_TxnType: txnType,
      ...baseFields(cfg, payment),
      pp_BankID: '',
      pp_ProductID: '',
      pp_ReturnURL: cfg.returnUrl,
      ppmpf_1: '',
      ppmpf_2: '',
      ppmpf_3: '',
      ppmpf_4: '',
      ppmpf_5: '',
    });
    return { kind: 'form', action: cfg.redirectUrl, fields, providerLabel: 'JazzCash' };
  }

  async function refundCall(payment: Payment, amount: number, url: string, withMpin: boolean): Promise<RefundOutcome> {
    const cfg = config();
    const body = signJazzcashFields(cfg.integritySalt, {
      pp_TxnRefNo: txnRefOf(payment),
      pp_Amount: String(amount * 100),
      pp_TxnCurrency: 'PKR',
      pp_MerchantID: cfg.merchantId,
      pp_Password: cfg.password,
      ...(withMpin && cfg.merchantMpin ? { pp_MerchantMPIN: cfg.merchantMpin } : {}),
    });
    const events: RefundOutcome['events'] = [{ kind: 'REFUND_REQUEST', payload: body }];
    try {
      const fields = await postJson(runtime.transport, url, body, 30_000);
      const record = fields ?? {};
      const code = firstStr(record, 'pp_ResponseCode', 'ResponseCode', 'responseCode');
      const message = firstStr(record, 'pp_ResponseMessage', 'ResponseMessage', 'responseMessage');
      events.push({ kind: 'REFUND_RESPONSE', payload: record, signatureValid: fields ? verifyJazzcashHash(cfg.integritySalt, record) : null });
      if (code === '000' || code === '131') return { status: 'COMPLETED', providerRefundId: null, message, events };
      if (code && ['132', '451', '452', '454', '455'].includes(code)) {
        return { status: 'MANUAL_REQUIRED', message: 'JazzCash cannot refund this automatically; refund it from the JazzCash merchant portal.', events };
      }
      return { status: 'FAILED', message: message ?? 'JazzCash refused the refund.', events };
    } catch (error) {
      if (isUnknownOutcomeError(error)) {
        events.push({ kind: 'REFUND_RESPONSE', payload: { error: 'timeout or network error' }, processingError: 'UNKNOWN_OUTCOME' });
        return { status: 'PROCESSING', message: 'JazzCash did not answer; check the merchant portal before retrying.', events };
      }
      throw error;
    }
  }

  return {
    key: 'jazzcash' as const,
    method,
    simulated: runtime.simulated,
    label: method === 'CARD' ? `${METHOD_LABELS.CARD} (JazzCash)` : 'JazzCash',
    config,
    inquire,
    pageLaunch,
    refundCall,
    isConfigured: () => runtime.config !== null,
    providerRefFor: (ref: string) => jazzcashTxnRefNo(ref),
    minInquiryIntervalMs: runtime.simulated ? 2_000 : 60_000,
  };
}

/** JAZZCASH method adapter (wallet). */
export function createJazzcashWalletAdapter(runtime: ProviderRuntime<JazzcashConfig | null>): PaymentProvider {
  const base = commonAdapter(runtime, 'JAZZCASH');
  const pageFlow = () => runtime.config?.walletFlow === 'page';

  async function runDeferredWallet(payment: Payment, wallet: WalletInput): Promise<ProviderResult[]> {
    const cfg = base.config();
    const local = e164ToLocal(wallet.mobileNumber);
    const fields: Record<string, string> =
      cfg.walletApiVersion === '2.0'
        ? {
            ...baseFields(cfg, payment),
            pp_MobileNumber: local,
            pp_CNIC: wallet.cnicLast6 ?? '',
            pp_DiscountedAmount: '',
            ppmpf_1: '',
            ppmpf_2: '',
            ppmpf_3: '',
            ppmpf_4: '',
            ppmpf_5: '',
          }
        : {
            pp_Version: '1.1',
            pp_TxnType: 'MWALLET',
            ...baseFields(cfg, payment),
            pp_BankID: '',
            pp_ProductID: '',
            pp_ReturnURL: cfg.returnUrl,
            ppmpf_1: local,
            ppmpf_2: '',
            ppmpf_3: '',
            ppmpf_4: '',
            ppmpf_5: '',
          };
    const body = signJazzcashFields(cfg.integritySalt, fields);
    const requestEvent: ProviderResult['event'] = { kind: 'INITIATE_REQUEST', payload: body };
    try {
      const response = await postJson(runtime.transport, cfg.mwalletUrl, body, cfg.apiTimeoutMs);
      if (!response) {
        return [{ status: 'PROCESSING', verified: true, event: { kind: 'INITIATE_RESPONSE', payload: { request: requestEvent.payload, error: 'non-JSON response' } } }];
      }
      const result = interpretJazzcashTransaction(response, cfg, { trustedChannel: true, eventKind: 'INITIATE_RESPONSE', dedupePrefix: 'jazzcash:wallet' });
      return [{ ...result, event: { ...result.event, payload: { request: body, response } } }];
    } catch (error) {
      if (isUnknownOutcomeError(error)) {
        // Timeout = unknown, never failed (§3.3): keep PROCESSING and confirm by Status Inquiry.
        return [{ status: 'PROCESSING', verified: true, event: { kind: 'INITIATE_RESPONSE', payload: { request: body, error: 'timeout or network error' } } }];
      }
      throw error;
    }
  }

  return {
    key: base.key,
    method: base.method,
    simulated: base.simulated,
    label: base.label,
    isConfigured: base.isConfigured,
    providerRefFor: base.providerRefFor,
    minInquiryIntervalMs: base.minInquiryIntervalMs,
    validateRequest({ wallet }) {
      if (pageFlow()) return null;
      if (!wallet?.mobileNumber) return { field: 'wallet.mobileNumber', message: 'Enter your JazzCash mobile number.' };
      if (runtime.config?.walletApiVersion !== '1.1' && !wallet.cnicLast6) {
        return { field: 'wallet.cnicLast6', message: 'Enter the last 6 digits of your CNIC (JazzCash asks for them).' };
      }
      return null;
    },
    async initiate(payment, ctx): Promise<InitiateOutcome> {
      if (pageFlow()) return { nextAction: { type: 'REDIRECT', target: 'LAUNCH' }, metadata: { flow: 'page', txnType: 'MWALLET' } };
      if (!ctx.wallet) throw new Error('wallet details are required');
      return {
        nextAction: { type: 'WALLET_APPROVAL', message: walletMessage(payment, maskMobile(ctx.wallet.mobileNumber)), expiresAt: payment.expiresAt?.toISOString() ?? null },
        metadata: { flow: 'api', apiVersion: runtime.config?.walletApiVersion ?? '2.0' },
        deferredWallet: ctx.wallet,
      };
    },
    runDeferredWallet,
    async launch(payment) {
      return base.pageLaunch(payment, 'MWALLET');
    },
    inquire: base.inquire,
    canInquire(payment) {
      const meta = readMeta(payment);
      return meta.walletInit === 'SENT' || Boolean(meta.lastLaunchAt) || Boolean(meta.jazzcash?.lastCode);
    },
    refund: runtime.config?.merchantMpin ? (payment, amount) => base.refundCall(payment, amount, base.config().walletRefundUrl, true) : null,
    nextInquiryAt(payment, now) {
      if (runtime.simulated) return addMs(now, 10_000);
      const meta = readMeta(payment);
      const sentAt = meta.walletSentAt ? new Date(meta.walletSentAt) : payment.createdAt;
      const first = addMinutes(sentAt, 10);
      if (now < first) return first;
      const window = addMinutes(payment.expiresAt ?? now, 30);
      return now < window ? addMinutes(now, 10) : addMinutes(now, 60);
    },
    expiryDeadline(payment) {
      const expires = payment.expiresAt ?? payment.createdAt;
      return payment.status === 'PROCESSING' ? addMinutes(expires, runtime.simulated ? 2 : 30) : addMinutes(expires, 1);
    },
    lateCheckAt(payment, now) {
      const meta = readMeta(payment);
      if (meta.walletInit !== 'SENT' && !meta.lastLaunchAt) return null;
      const until = addMs(payment.createdAt, 24 * 60 * MINUTE);
      return now < until ? addMinutes(now, runtime.simulated ? 1 : 60) : null;
    },
  };
}

/** CARD adapter on JazzCash's hosted card page (MPAY) - the documented fallback acquirer. */
export function createJazzcashCardAdapter(runtime: ProviderRuntime<JazzcashConfig | null>): PaymentProvider {
  const base = commonAdapter(runtime, 'CARD');
  return {
    key: base.key,
    method: base.method,
    simulated: base.simulated,
    label: base.label,
    isConfigured: base.isConfigured,
    providerRefFor: base.providerRefFor,
    minInquiryIntervalMs: base.minInquiryIntervalMs,
    validateRequest: () => null,
    async initiate() {
      return { nextAction: { type: 'REDIRECT', target: 'LAUNCH' }, metadata: { flow: 'page', txnType: 'MPAY' } };
    },
    async launch(payment) {
      return base.pageLaunch(payment, 'MPAY');
    },
    inquire: base.inquire,
    canInquire: (payment) => Boolean(readMeta(payment).lastLaunchAt) || Boolean(readMeta(payment).jazzcash?.lastCode),
    refund: (payment, amount) => base.refundCall(payment, amount, base.config().cardRefundUrl, false),
    nextInquiryAt(payment, now) {
      if (!readMeta(payment).lastLaunchAt) return null;
      return addMs(now, runtime.simulated ? 10_000 : 10 * MINUTE);
    },
    expiryDeadline(payment) {
      return addMinutes(payment.expiresAt ?? payment.createdAt, runtime.simulated ? 2 : 30);
    },
    lateCheckAt(payment, now) {
      if (!readMeta(payment).lastLaunchAt) return null;
      const until = addMs(payment.createdAt, 24 * 60 * MINUTE);
      return now < until ? addMinutes(now, runtime.simulated ? 1 : 60) : null;
    },
  };
}
