/**
 * In-process emulation of the provider APIs for SIMULATED payments (dev simulator only).
 *
 * Simulated adapters use {@link simulatorTransport} instead of the network. The emulation behaves like the
 * documented provider APIs and signs/verifies with the simulator test keys, so OUR real request signing,
 * response verification, parsing and mapping code runs unchanged:
 *   JazzCash  - m-wallet v2.0/v1.1, status inquiry, refunds (pp_SecureHash HMAC-SHA256)
 *   Easypaisa - v5 (RSA SHA256withRSA, signature-first envelopes) / v4 initiate + inquire
 *   Safepay   - E1 tracker, E2 TBT, E4 Raast actions, E5 status, E6 reporter, E7 refund
 * The provider-side state of each simulated payment lives in Payment.metadata.sim and is changed by the
 * TEST MODE pages (./actions.ts). Nothing here can run in production (isPaymentSimulatorEnabled()).
 */
import { randomInt, randomUUID } from 'node:crypto';

import { prisma, type Payment } from '../../../lib/db';
import { isPaymentSimulatorEnabled } from '../config';
import { patchPaymentNow, readMeta, type SimState } from '../meta';
import { extractTopLevelObjectText, signText, verifyText } from '../providers/easypaisa/crypto';
import type { HttpRequest, HttpResponse, HttpTransport } from '../providers/http';
import { computeJazzcashHash, verifyJazzcashHash } from '../providers/jazzcash/hash';
import { asRecord, karachiCompact, karachiEasypaisa, str } from '../util';
import { SIM_EASYPAISA, SIM_JAZZCASH, SIM_PROVIDER_BASE, SIM_SAFEPAY, simEasypaisaKeys } from './keys';

const json = (status: number, body: unknown): HttpResponse => ({ status, headers: { 'content-type': 'application/json' }, text: JSON.stringify(body) });

function simOf(payment: Payment): SimState {
  return readMeta(payment).sim ?? { state: 'AWAITING' };
}

async function setSim(paymentId: string, patch: Partial<SimState>): Promise<void> {
  await patchPaymentNow(paymentId, { sim: { ...patch, updatedAt: new Date().toISOString() } as SimState });
}

/** Amount the emulated provider reports (minor units), honouring the WRONG_AMOUNT scenario. */
export function simReportedMinor(payment: Payment): number {
  return payment.amount * 100 + (simOf(payment).scenario === 'WRONG_AMOUNT' ? 50_000 : 0);
}

/** Currency the emulated provider reports, honouring WRONG_CURRENCY. */
export function simReportedCurrency(payment: Payment): string {
  return simOf(payment).scenario === 'WRONG_CURRENCY' ? 'USD' : 'PKR';
}

// ---------------------------------------------------------------------------------------------------
// JazzCash
// ---------------------------------------------------------------------------------------------------

function jazzcashSigned(fields: Record<string, string>): Record<string, string> {
  return { ...fields, pp_SecureHash: computeJazzcashHash(SIM_JAZZCASH.integritySalt, fields) };
}

/** Transaction result fields for the current simulated state (wallet response / IPN / page return). */
export function simJazzcashCode(sim: SimState): { code: string; message: string } {
  if (sim.scenario === 'CASH' && sim.state === 'PAID') return { code: '124', message: 'Order is placed and waiting for financials.' };
  switch (sim.state) {
    case 'PAID':
      return { code: '000', message: 'Thank you for Using JazzCash, your transaction was successful.' };
    case 'DECLINED':
      return { code: sim.declineCode ?? '004', message: 'Low balance' };
    case 'CANCELLED':
      return { code: '112', message: 'Transaction Cancelled by User' };
    case 'EXPIRED':
      return { code: '116', message: 'Transaction Expired' };
    default:
      return { code: '157', message: 'Transaction is pending.' };
  }
}

async function jazzcashWallet(body: Record<string, unknown>): Promise<HttpResponse> {
  if (!verifyJazzcashHash(SIM_JAZZCASH.integritySalt, body)) return json(200, jazzcashSigned({ pp_ResponseCode: '115', pp_ResponseMessage: 'Invalid hash received' }));
  if (body.pp_MerchantID !== SIM_JAZZCASH.merchantId || body.pp_Password !== SIM_JAZZCASH.password) {
    return json(200, jazzcashSigned({ pp_ResponseCode: '101', pp_ResponseMessage: 'Invalid merchant credentials' }));
  }
  const txnRef = str(body.pp_TxnRefNo) ?? '';
  const payment = await prisma.payment.findFirst({ where: { provider: 'jazzcash', providerRef: txnRef, isSimulated: true } });
  if (!payment) return json(200, jazzcashSigned({ pp_ResponseCode: '110', pp_ResponseMessage: 'Invalid value for pp_TxnRefNo' }));
  const existing = readMeta(payment).sim;
  if (!existing) await setSim(payment.id, { state: 'AWAITING' });
  const sim = existing ?? { state: 'AWAITING' as const };
  // The real API holds the call until the customer answers the MPIN prompt; the emulation answers at once:
  // "pending" unless the TEST MODE page already decided.
  const { code, message } = simJazzcashCode(sim);
  const response: Record<string, string> = {
    pp_Amount: String(simReportedMinor(payment)),
    pp_AuthCode: code === '000' ? String(randomInt(100000, 999999)) : '',
    pp_BillReference: str(body.pp_BillReference) ?? '',
    pp_Language: 'EN',
    pp_MerchantID: SIM_JAZZCASH.merchantId,
    pp_ResponseCode: code,
    pp_ResponseMessage: message,
    pp_RetrievalReferenceNo: code === '000' ? String(randomInt(100000000000, 999999999999)) : '',
    pp_SubMerchantID: '',
    pp_TxnCurrency: simReportedCurrency(payment),
    pp_TxnDateTime: str(body.pp_TxnDateTime) ?? karachiCompact(new Date()),
    pp_TxnRefNo: txnRef,
    pp_MobileNumber: str(body.pp_MobileNumber) ?? str(body.ppmpf_1) ?? '',
    pp_CNIC: str(body.pp_CNIC) ?? '',
    pp_DiscountedAmount: '',
    ...(sim.scenario === 'CASH' ? { pp_TxnType: 'OTC' } : {}),
  };
  return json(200, jazzcashSigned(response));
}

async function jazzcashInquiry(body: Record<string, unknown>): Promise<HttpResponse> {
  if (!verifyJazzcashHash(SIM_JAZZCASH.integritySalt, body) || body.pp_Password !== SIM_JAZZCASH.password) {
    return json(200, jazzcashSigned({ pp_ResponseCode: '115', pp_ResponseMessage: 'Invalid hash received' }));
  }
  const txnRef = str(body.pp_TxnRefNo) ?? '';
  const payment = await prisma.payment.findFirst({ where: { provider: 'jazzcash', providerRef: txnRef, isSimulated: true } });
  const sim = payment ? readMeta(payment).sim : null;
  if (!payment || !sim) return json(200, jazzcashSigned({ pp_ResponseCode: '109', pp_ResponseMessage: 'Transaction does not exist.', pp_TxnRefNo: txnRef }));
  const { code, message } = simJazzcashCode(sim);
  const paid = sim.state === 'PAID' && code !== '124';
  return json(
    200,
    jazzcashSigned({
      pp_ResponseCode: '000',
      pp_ResponseMessage: 'Thank you for Using JazzCash, your operation successfully completed.',
      pp_PaymentResponseCode: paid ? '121' : code,
      pp_PaymentResponseMessage: paid ? 'Transaction has been marked confirmed by Merchant' : message,
      pp_Status: paid ? 'Completed' : sim.state === 'AWAITING' ? 'Pending' : 'Failed',
      pp_MerchantID: SIM_JAZZCASH.merchantId,
      pp_RetrievalReferenceNo: paid ? `9${payment.id.replace(/\D/g, '').slice(0, 11).padEnd(11, '0')}` : '',
      pp_TxnRefNo: txnRef,
      pp_TxnType: sim.scenario === 'CASH' ? 'OTC' : readMeta(payment).jazzcash?.flow === 'page' && payment.method === 'CARD' ? 'MPAY' : 'MWALLET',
      pp_Amount: String(simReportedMinor(payment)),
      pp_TxnDateTime: karachiCompact(payment.createdAt),
      pp_BillReference: txnRef,
      pp_SettlementDate: paid ? karachiCompact(new Date()).slice(0, 8) : '',
      pp_AuthCode: paid ? '123456' : '',
    }),
  );
}

async function jazzcashRefund(body: Record<string, unknown>): Promise<HttpResponse> {
  if (!verifyJazzcashHash(SIM_JAZZCASH.integritySalt, body) || body.pp_Password !== SIM_JAZZCASH.password) {
    return json(200, jazzcashSigned({ pp_ResponseCode: '115', pp_ResponseMessage: 'Invalid hash received' }));
  }
  const payment = await prisma.payment.findFirst({ where: { provider: 'jazzcash', providerRef: str(body.pp_TxnRefNo) ?? '', isSimulated: true } });
  if (!payment || simOf(payment).state !== 'PAID') return json(200, jazzcashSigned({ pp_ResponseCode: '132', pp_ResponseMessage: 'Sorry! The selected transaction cannot be refunded.' }));
  const refunded = (simOf(payment).refundedMinor ?? 0) + Number(body.pp_Amount ?? 0);
  if (refunded > payment.amount * 100) return json(200, jazzcashSigned({ pp_ResponseCode: '132', pp_ResponseMessage: 'Sorry! The selected transaction cannot be refunded.' }));
  await setSim(payment.id, { refundedMinor: refunded });
  return json(200, jazzcashSigned({ pp_ResponseCode: '000', pp_ResponseMessage: 'Refund processed successfully.' }));
}

// ---------------------------------------------------------------------------------------------------
// Easypaisa
// ---------------------------------------------------------------------------------------------------

function easypaisaReply(version: string, response: Record<string, unknown>): HttpResponse {
  if (version === 'v4') return json(200, response);
  const responseText = JSON.stringify(response);
  const signature = signText(responseText, simEasypaisaKeys().provider.privateKey);
  // Signature first, like the official figure - our verifier must not depend on key order.
  return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, text: `{"signature":${JSON.stringify(signature)},"response":${responseText}}` };
}

function easypaisaRequest(version: string, request: HttpRequest): { ok: boolean; body: Record<string, unknown> | null } {
  const credentials = request.headers?.credentials ?? '';
  const expected = Buffer.from(`${SIM_EASYPAISA.username}:${SIM_EASYPAISA.password}`).toString('base64');
  if (credentials !== expected) return { ok: false, body: null };
  const raw = request.body ?? '';
  if (version === 'v4') return { ok: true, body: asRecord(JSON.parse(raw)) };
  const requestText = extractTopLevelObjectText(raw, 'request');
  const envelope = asRecord(JSON.parse(raw));
  const signature = typeof envelope?.signature === 'string' ? envelope.signature : '';
  if (!requestText || !verifyText(requestText, signature, simEasypaisaKeys().merchant.publicKey)) return { ok: false, body: asRecord(envelope?.request) };
  return { ok: true, body: asRecord(envelope?.request) };
}

async function easypaisaInitiate(version: string, request: HttpRequest): Promise<HttpResponse> {
  const { ok, body } = easypaisaRequest(version, request);
  if (!ok || !body) return easypaisaReply(version, { responseCode: body ? '0024' : '0010', responseDesc: body ? 'SIGNATURE_INVALID' : 'INVALID CREDENTIALS' });
  if (body.transactionType !== 'MA') return easypaisaReply(version, { responseCode: '0021', responseDesc: 'INVALID_PAYMENT_METHOD' });
  const payment = await prisma.payment.findFirst({ where: { provider: 'easypaisa', ref: str(body.orderId) ?? '', isSimulated: true } });
  if (!payment || String(body.storeId) !== SIM_EASYPAISA.storeId) return easypaisaReply(version, { responseCode: '0006', responseDesc: 'INVALID STORE ID' });
  if (!readMeta(payment).sim) await setSim(payment.id, { state: 'AWAITING' });
  return easypaisaReply(version, {
    orderId: payment.ref,
    storeId: Number(SIM_EASYPAISA.storeId),
    transactionId: String(randomInt(100000, 9999999)),
    transactionDateTime: karachiEasypaisa(new Date()),
    optional1: str(body.optional1) ?? '',
    responseCode: '0000',
    responseDesc: 'SUCCESS',
  });
}

async function easypaisaInquire(version: string, request: HttpRequest): Promise<HttpResponse> {
  const { ok, body } = easypaisaRequest(version, request);
  if (!ok || !body) return easypaisaReply(version, { responseCode: body ? '0024' : '0010', responseDesc: body ? 'SIGNATURE_INVALID' : 'INVALID CREDENTIALS' });
  if (body.accountNum !== SIM_EASYPAISA.accountNum) return easypaisaReply(version, { responseCode: '0004', responseDesc: 'INVALID MERCHANT ACCOUNT NUMBER' });
  const payment = await prisma.payment.findFirst({ where: { provider: 'easypaisa', ref: str(body.orderId) ?? '', isSimulated: true } });
  const sim = payment ? readMeta(payment).sim : null;
  if (!payment || !sim) return easypaisaReply(version, { orderId: str(body.orderId) ?? '', responseCode: '0003', responseDesc: 'INVALID ORDER ID' });
  const status = { AWAITING: 'PENDING', PAID: 'PAID', DECLINED: 'FAILED', CANCELLED: 'FAILED', EXPIRED: 'EXPIRED', REVERSED: 'REVERSED' }[sim.state];
  const cash = sim.scenario === 'CASH';
  return easypaisaReply(version, {
    orderId: payment.ref,
    accountNum: SIM_EASYPAISA.accountNum,
    storeId: Number(SIM_EASYPAISA.storeId),
    storeName: 'Poday Wala (TEST MODE simulator)',
    ...(cash ? { paymentToken: '40931912' } : {}),
    transactionStatus: status,
    transactionAmount: simReportedMinor(payment) / 100,
    transactionDateTime: karachiEasypaisa(payment.createdAt),
    msisdn: '03000000000',
    paymentMode: cash ? 'OTC' : 'MA',
    ...(sim.state === 'DECLINED' ? { errorCode: sim.declineCode ?? '0013' } : sim.state === 'CANCELLED' ? { errorCode: '0012' } : {}),
    responseCode: '0000',
    responseDesc: 'SUCCESS',
  });
}

// ---------------------------------------------------------------------------------------------------
// Safepay
// ---------------------------------------------------------------------------------------------------

const tbts = new Map<string, number>();

/** True when `tbt` was minted by the emulator and has not expired (30 min). */
export function isSimTbtValid(tbt: string | null | undefined): boolean {
  if (!tbt) return false;
  const exp = tbts.get(tbt);
  return exp !== undefined && exp > Date.now();
}

function safepayOk(status: number, data: unknown): HttpResponse {
  return json(status, { data, status: { errors: [], message: 'success' } });
}

function safepayFail(status: number, error: string): HttpResponse {
  return json(status, { data: null, status: { errors: [error], message: 'fail' } });
}

function secretOk(request: HttpRequest): boolean {
  return request.headers?.['x-sfpy-merchant-secret'] === SIM_SAFEPAY.secretKey;
}

async function trackerPayment(tracker: string): Promise<Payment | null> {
  // The emulator remembers its trackers in metadata.sim.tracker (Payment.providerTxnId is only set after E1 returns).
  return prisma.payment.findFirst({
    where: { provider: 'safepay', isSimulated: true, OR: [{ providerTxnId: tracker }, { metadata: { path: ['sim', 'tracker'], equals: tracker } }] },
  });
}

/** Tracker state + raast_payment for the simulated state. */
function safepayTracker(payment: Payment, sim: SimState) {
  const intent = sim.scenario === 'CASH' ? 'OTC_CASH' : payment.method === 'RAAST' ? 'RAAST' : 'CYBERSOURCE';
  const refunded = sim.refundedMinor ?? 0;
  let state: string;
  let raastStatus: string | null = null;
  if (payment.method === 'RAAST') {
    raastStatus = { AWAITING: 'INITIATED', PAID: 'CAPTURED', DECLINED: 'REJECTED', CANCELLED: 'CANCELLED', EXPIRED: 'INITIATED', REVERSED: 'REVERSED' }[sim.state];
    state = sim.state === 'PAID' ? 'TRACKER_ENDED' : sim.state === 'REVERSED' ? 'TRACKER_REVERSED' : 'TRACKER_STARTED';
  } else {
    state = { AWAITING: 'TRACKER_STARTED', PAID: 'TRACKER_ENDED', DECLINED: 'TRACKER_STARTED', CANCELLED: 'TRACKER_CANCELLED', EXPIRED: 'TRACKER_EXPIRED', REVERSED: 'TRACKER_REVERSED' }[sim.state];
  }
  if (sim.state === 'PAID' && refunded > 0) state = refunded >= payment.amount * 100 ? 'TRACKER_REFUNDED' : 'TRACKER_PARTIAL_REFUND';
  const amount = simReportedMinor(payment);
  return {
    token: sim.tracker,
    client: SIM_SAFEPAY.apiKey,
    environment: 'sandbox',
    state,
    payment_method_kind: payment.method === 'RAAST' ? 'wallet' : 'card',
    intent,
    mode: 'payment',
    entry_mode: 'raw',
    purchase_totals: {
      quote_amount: { currency: simReportedCurrency(payment), amount },
      base_amount: { currency: simReportedCurrency(payment), amount },
      conversion_rate: { base_currency: 'PKR', quote_currency: 'PKR', rate: 1 },
    },
    metadata: { order_id: payment.ref, payment_id: payment.id },
    ...(payment.method === 'RAAST' && sim.raast
      ? {
          raast_payment: {
            kind: sim.raast.kind,
            request_id: sim.raast.requestId,
            status: raastStatus,
            expires_at: { seconds: Math.floor(new Date(sim.raast.expiresAt).getTime() / 1000) },
            ...(sim.state === 'DECLINED' ? { failure_code: sim.declineCode ?? 'rejected_by_payer' } : {}),
          },
        }
      : {}),
  };
}

async function safepayRoute(request: HttpRequest, path: string): Promise<HttpResponse> {
  const body = request.body ? asRecord(JSON.parse(request.body)) : null;
  if (request.method === 'POST' && path === '/order/payments/v3/') {
    if (!secretOk(request) || body?.merchant_api_key !== SIM_SAFEPAY.apiKey) return safepayFail(401, 'unauthorized');
    const meta = asRecord(body.metadata);
    const payment = await prisma.payment.findFirst({ where: { id: str(meta?.payment_id) ?? '00000000-0000-0000-0000-000000000000', provider: 'safepay', isSimulated: true } });
    if (!payment || body.amount !== payment.amount * 100 || body.currency !== 'PKR') return safepayFail(400, 'validation error: invalid amount or payment');
    const tracker = `track_${randomUUID()}`;
    await setSim(payment.id, { state: 'AWAITING', tracker });
    return safepayOk(201, {
      tracker: { token: tracker, client: SIM_SAFEPAY.apiKey, environment: 'sandbox', state: 'TRACKER_STARTED', intent: body.intent, mode: 'payment', entry_mode: 'raw', purchase_totals: { quote_amount: { currency: 'PKR', amount: body.amount } }, metadata: {} },
      capabilities: { CYBERSOURCE: true, MPGS: true, RAAST: true },
    });
  }
  if (request.method === 'POST' && path === '/client/passport/v1/token') {
    if (!secretOk(request)) return safepayFail(401, 'unauthorized');
    const tbt = `${randomUUID().replace(/-/g, '')}${randomUUID().replace(/-/g, '')}==`;
    tbts.set(tbt, Date.now() + 30 * 60_000);
    return safepayOk(200, tbt);
  }
  const statusMatch = /^\/order\/payments\/v3\/(track_[\w-]+)\/status$/.exec(path);
  if (request.method === 'GET' && statusMatch?.[1]) {
    if (!secretOk(request)) return safepayFail(401, 'unauthorized');
    const payment = await trackerPayment(statusMatch[1]);
    if (!payment) return safepayFail(404, 'tracker not found');
    return safepayOk(200, { tracker: safepayTracker(payment, simOf(payment)) });
  }
  const reporterMatch = /^\/reporter\/api\/v1\/payments\/(track_[\w-]+)$/.exec(path);
  if (request.method === 'GET' && reporterMatch?.[1]) {
    if (!secretOk(request)) return json(401, { code: 'error.unauthorized_access', message: 'unauthorized' });
    const payment = await trackerPayment(reporterMatch[1]);
    if (!payment) return json(404, { code: 'error.not_found' });
    const minor = payment.amount * 100;
    const fee = Math.round(minor * 0.029) + 3_000; // published card pricing: 2.9% + Rs 30 (excl. tax)
    return json(200, { ok: true, data: { state: safepayTracker(payment, simOf(payment)).state, charge: { amount: { currency: 'PKR', amount: minor }, fees: { currency: 'PKR', amount: fee }, tax: { currency: 'PKR', amount: 0 } } } });
  }
  const refundMatch = /^\/order\/payments\/v3\/(track_[\w-]+)\/refund$/.exec(path);
  if (request.method === 'POST' && refundMatch?.[1]) {
    if (!secretOk(request)) return safepayFail(401, 'unauthorized');
    const payment = await trackerPayment(refundMatch[1]);
    if (!payment) return safepayFail(404, 'tracker not found');
    const sim = simOf(payment);
    const amount = Number(body?.amount ?? 0);
    const refunded = (sim.refundedMinor ?? 0) + amount;
    if (sim.state !== 'PAID' || amount <= 0 || refunded > payment.amount * 100) return safepayFail(400, `cannot refund tracker in state ${safepayTracker(payment, sim).state}`);
    await setSim(payment.id, { refundedMinor: refunded });
    return safepayOk(200, { tracker: { ...safepayTracker(payment, { ...sim, refundedMinor: refunded }) }, action: {} });
  }
  const actionMatch = /^\/order\/payments\/v3\/(track_[\w-]+)$/.exec(path);
  if (request.method === 'POST' && actionMatch?.[1]) {
    const tbt = (request.headers?.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!isSimTbtValid(tbt)) return safepayFail(401, 'unauthorized');
    const payment = await trackerPayment(actionMatch[1]);
    if (!payment) return safepayFail(404, 'tracker not found');
    const raast = asRecord(asRecord(body?.payload)?.raast);
    const kind = raast?.kind === 'RTP' ? 'RTP' : raast?.kind === 'DYNAMIC_QR' ? 'DYNAMIC_QR' : null;
    if (!kind) return safepayFail(400, 'validation error: unsupported action');
    if (kind === 'RTP') {
      const payer = asRecord(raast?.payer);
      if (!payer || !/^03\d{9}$/.test(String(payer.identifier ?? ''))) return safepayFail(400, 'invalid_identifier');
    }
    const minutes = Math.min(180, Math.max(1, Number(raast?.expiry_in_minutes ?? 15)));
    const simRaast = { kind, requestId: randomUUID(), expiresAt: new Date(Date.now() + minutes * 60_000).toISOString() } as const;
    await setSim(payment.id, { state: 'AWAITING', raast: simRaast });
    return safepayOk(200, {
      tracker: {
        token: actionMatch[1],
        state: 'TRACKER_STARTED',
        next_actions: { RAAST: { kind: 'NOOP', request_id: simRaast.requestId } },
        raast_payment: {
          kind,
          request_id: simRaast.requestId,
          status: 'INITIATED',
          expires_at: { seconds: Math.floor(new Date(simRaast.expiresAt).getTime() / 1000) },
          ...(kind === 'DYNAMIC_QR' ? { qr_code: { code: `PW-TEST-RAAST:${payment.ref}`, token: `qr_${randomUUID()}` } } : { payment_id: `pm_${randomUUID()}` }),
        },
      },
    });
  }
  return safepayFail(404, 'not found');
}

// ---------------------------------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------------------------------

/** In-process transport for simulated payments (refuses to work when the simulator is disabled). */
export const simulatorTransport: HttpTransport = async (request) => {
  if (!isPaymentSimulatorEnabled()) throw new Error('The payment simulator is disabled');
  const url = new URL(request.url);
  const index = url.pathname.indexOf(SIM_PROVIDER_BASE);
  if (index === -1) return json(404, { error: 'not a simulator URL' });
  const rest = url.pathname.slice(index + SIM_PROVIDER_BASE.length);
  const [, provider, ...parts] = rest.split('/');
  const path = `/${parts.join('/')}`;
  if (provider === 'jazzcash') {
    const body = asRecord(JSON.parse(request.body ?? '{}')) ?? {};
    if (/\/m-wallet$/.test(path)) return jazzcashWallet(body);
    if (/\/status\/inquiry$/.test(path)) return jazzcashInquiry(body);
    if (/\/refund$/.test(path)) return jazzcashRefund(body);
  }
  if (provider === 'easypaisa') {
    const match = /^\/easypay-service\/rest\/(v4|v5)\/(initiate-ma-transaction|inquire-transaction)$/.exec(path);
    if (match?.[1] && match[2] === 'initiate-ma-transaction') return easypaisaInitiate(match[1], request);
    if (match?.[1] && match[2] === 'inquire-transaction') return easypaisaInquire(match[1], request);
  }
  if (provider === 'safepay') return safepayRoute(request, path === '/order/payments/v3' ? '/order/payments/v3/' : path);
  return json(404, { error: 'unknown simulator endpoint' });
};
