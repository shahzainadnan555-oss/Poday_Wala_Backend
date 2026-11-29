/**
 * TEST MODE simulator actions (dev only). A button on a simulator page changes the emulated provider-side state
 * of a simulated payment and then does what the real provider would do next:
 *   Safepay card  → signed `payment.succeeded` / `payment.failed` webhook to OUR webhook endpoint, browser
 *                   redirect to redirect_url / cancel_url;
 *   JazzCash      → signed IPN to OUR IPN endpoint (wallet API flow) or a signed browser POST to OUR return URL
 *                   (Page Redirection flow);
 *   Easypaisa     → IPN `GET …/ipn?url=<order-status URL>` (PAID only, like the real service), otherwise the
 *                   same status inquiry the poller runs;
 *   Raast         → no webhook exists: the poller's status inquiry.
 * "Delay" changes the state without any notification, so confirmation must come from the status inquiry
 * (GET /payments/:id or the polling job). Everything goes through the real verification code.
 */
import { randomInt, randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';

import type { Payment } from '../../../lib/db';
import { apiUrl, assertSimulatorAllowed, callbackUrl } from '../config';
import { inquireAndApply } from '../inquiry';
import { patchPaymentNow, readMeta, type SimState } from '../meta';
import { computeSafepaySignature } from '../providers/safepay/signature';
import { computeJazzcashHash } from '../providers/jazzcash/hash';
import { karachiCompact } from '../util';
import { simJazzcashCode, simReportedCurrency, simReportedMinor } from './emulator';
import { SIM_EASYPAISA, SIM_JAZZCASH, SIM_PROVIDER_BASE, SIM_SAFEPAY } from './keys';

export type SimAction = 'approve' | 'decline' | 'cancel' | 'delay' | 'expire';
export type SimScenario = 'WRONG_AMOUNT' | 'WRONG_CURRENCY' | 'CASH';

/** What the browser should see after an action. */
export type SimActionResult =
  | { kind: 'redirect'; location: string }
  | { kind: 'page'; title: string; message: string }
  | { kind: 'form'; action: string; fields: Record<string, string> };

/** The flavour of simulator a payment uses. */
export function simulatorFlavour(payment: Payment): 'card' | 'jazzcash-wallet' | 'jazzcash-page' | 'easypaisa' | 'raast' {
  if (payment.method === 'RAAST') return 'raast';
  if (payment.provider === 'easypaisa') return 'easypaisa';
  if (payment.provider === 'jazzcash') return readMeta(payment).jazzcash?.flow === 'page' ? 'jazzcash-page' : 'jazzcash-wallet';
  return 'card';
}

async function setSim(payment: Payment, patch: Partial<SimState>): Promise<Payment> {
  return patchPaymentNow(payment.id, { sim: { ...patch, updatedAt: new Date().toISOString() } as SimState });
}

function nextState(action: SimAction): SimState['state'] {
  switch (action) {
    case 'approve':
    case 'delay':
      return 'PAID';
    case 'decline':
      return 'DECLINED';
    case 'cancel':
      return 'CANCELLED';
    case 'expire':
      return 'EXPIRED';
    default:
      return 'AWAITING';
  }
}

/** Builds the JazzCash response fields the hosted page / IPN would send for the simulated state. */
export function simJazzcashResultFields(payment: Payment, sim: SimState, includePassword: boolean): Record<string, string> {
  const { code, message } = simJazzcashCode(sim);
  const page = readMeta(payment).jazzcash?.flow === 'page';
  const txnType = sim.scenario === 'CASH' ? 'OTC' : payment.method === 'CARD' ? 'MPAY' : 'MWALLET';
  const fields: Record<string, string> = {
    pp_Version: '1.1',
    pp_TxnType: txnType,
    pp_BankID: '',
    pp_ProductID: '',
    ...(includePassword ? { pp_Password: SIM_JAZZCASH.password } : {}),
    ...(page ? { pp_Language: 'EN', pp_MerchantID: SIM_JAZZCASH.merchantId, pp_SubMerchantId: '', pp_BillReference: payment.providerRef ?? '' } : {}),
    pp_TxnRefNo: payment.providerRef ?? '',
    pp_Amount: String(simReportedMinor(payment)),
    pp_TxnCurrency: simReportedCurrency(payment),
    pp_TxnDateTime: karachiCompact(payment.createdAt),
    pp_ResponseCode: code,
    pp_ResponseMessage: message,
    pp_AuthCode: code === '000' ? String(randomInt(100000, 999999)) : '',
    pp_SettlementExpiry: '',
    pp_RetreivalReferenceNo: code === '000' ? String(randomInt(100000000000, 999999999999)) : '',
  };
  return { ...fields, pp_SecureHash: computeJazzcashHash(SIM_JAZZCASH.integritySalt, fields) };
}

async function sendJazzcashIpn(app: FastifyInstance, payment: Payment): Promise<void> {
  const sim = readMeta(payment).sim ?? { state: 'AWAITING' };
  await app.inject({ method: 'POST', url: '/api/v1/payments/callbacks/jazzcash/ipn', headers: { 'content-type': 'application/json' }, payload: JSON.stringify(simJazzcashResultFields(payment, sim, true)) });
}

/** Builds and signs a Safepay webhook for the simulated tracker (HMAC-SHA512 over the raw body). */
export function simSafepayWebhook(payment: Payment, type: 'payment.succeeded' | 'payment.failed'): { body: string; signature: string } {
  const sim = readMeta(payment).sim ?? { state: 'AWAITING' };
  const now = Date.now();
  const amount = simReportedMinor(payment);
  const fee = Math.round(amount * 0.029) + 3_000;
  const data =
    type === 'payment.succeeded'
      ? {
          tracker: sim.tracker,
          intent: sim.scenario === 'CASH' ? 'OTC_CASH' : 'CYBERSOURCE',
          state: 'TRACKER_ENDED',
          net: amount - fee,
          fee,
          amount,
          currency: simReportedCurrency(payment),
          metadata: { order_id: payment.ref, source: 'poday-wala-simulator' },
          charged_at: { seconds: Math.floor(now / 1000), nanos: 0 },
        }
      : { tracker: sim.tracker, intent: 'CYBERSOURCE', state: 'TRACKER_ENROLLED', category: 'PAYMENT_METHOD_ERROR', code: '403', message: 'Card declined (simulated)', failed_at: { seconds: Math.floor(now / 1000), nanos: 0 } };
  const body = JSON.stringify({
    token: `evt_${randomUUID()}`,
    version: '2.0.0',
    merchant_api_key: SIM_SAFEPAY.apiKey,
    type,
    endpoint: callbackUrl('safepay', 'webhook'),
    data,
    created_at: { seconds: Math.floor(now / 1000), nanos: 0 },
  });
  return { body, signature: computeSafepaySignature(SIM_SAFEPAY.webhookSecret, body) };
}

async function sendSafepayWebhook(app: FastifyInstance, payment: Payment, type: 'payment.succeeded' | 'payment.failed'): Promise<void> {
  const { body, signature } = simSafepayWebhook(payment, type);
  await app.inject({ method: 'POST', url: '/api/v1/payments/callbacks/safepay/webhook', headers: { 'content-type': 'application/json', 'x-sfpy-signature': signature }, payload: body });
}

/** The Easypaisa IPN URL for a simulated order (points at the emulator's order-status path). */
export function simEasypaisaIpnUrl(payment: Payment): string {
  return apiUrl(`${SIM_PROVIDER_BASE}/easypaisa/easypay-service/rest/v1/order-status/${SIM_EASYPAISA.accountNum}/${payment.ref}`);
}

async function sendEasypaisaIpn(app: FastifyInstance, payment: Payment): Promise<void> {
  await app.inject({ method: 'GET', url: `/api/v1/payments/callbacks/easypaisa/ipn?url=${encodeURIComponent(simEasypaisaIpnUrl(payment))}` });
}

const DONE = {
  title: 'Done (TEST MODE)',
  message: 'The simulated provider has answered. Go back to the Poday Wala app - it shows the verified result.',
};

/** Performs a simulator action for a simulated, still-open payment. */
export async function performSimulatorAction(app: FastifyInstance, payment: Payment, action: SimAction, scenario: SimScenario | null): Promise<SimActionResult> {
  assertSimulatorAllowed();
  if (!payment.isSimulated) throw new Error('Not a simulated payment');
  const flavour = simulatorFlavour(payment);
  const state = nextState(action);
  const patch: Partial<SimState> = { state, scenario: action === 'approve' ? scenario : null };
  if (action === 'decline') patch.declineCode = flavour === 'easypaisa' ? '0013' : flavour === 'raast' ? 'rejected_by_payer' : '004';
  const current = readMeta(payment).sim;
  if (flavour === 'raast' && action === 'expire' && current?.raast) patch.raast = { ...current.raast, expiresAt: new Date(Date.now() - 3 * 60_000).toISOString() };
  const updated = await setSim(payment, patch);

  switch (flavour) {
    case 'card':
      if (action === 'approve') {
        await sendSafepayWebhook(app, updated, 'payment.succeeded');
        return { kind: 'redirect', location: apiUrl(`/pay/return/${payment.id}?tracker=${encodeURIComponent(readMeta(updated).sim?.tracker ?? '')}`) };
      }
      if (action === 'decline') {
        await sendSafepayWebhook(app, updated, 'payment.failed');
        return { kind: 'page', title: 'Card declined (TEST MODE)', message: 'The simulated bank declined this card. On the real checkout you could try another card. Go back and choose an option.' };
      }
      if (action === 'cancel' || action === 'expire') return { kind: 'redirect', location: apiUrl(`/pay/return/${payment.id}/cancelled`) };
      return { kind: 'page', title: 'Paid - confirmation delayed (TEST MODE)', message: 'The simulated card payment succeeded but no webhook was sent. The app confirms it with a status check.' };
    case 'jazzcash-page': {
      if (action === 'delay') return { kind: 'page', title: 'Paid - no return (TEST MODE)', message: 'The simulated JazzCash payment succeeded but the browser did not return. The app confirms it with a status check.' };
      const sim = readMeta(updated).sim ?? { state };
      return { kind: 'form', action: callbackUrl('jazzcash', 'return'), fields: simJazzcashResultFields(updated, sim, false) };
    }
    case 'jazzcash-wallet':
      if (action !== 'delay') await sendJazzcashIpn(app, updated);
      return action === 'delay' ? { kind: 'page', title: 'Approved - notification delayed (TEST MODE)', message: 'JazzCash (simulated) approved the payment but sent no notification. The app confirms it with a status check.' } : { kind: 'page', ...DONE };
    case 'easypaisa':
      if (action === 'approve') await sendEasypaisaIpn(app, updated);
      else if (action !== 'delay') await inquireAndApply(payment.id, { reason: 'SIMULATOR', force: true });
      return action === 'delay' ? { kind: 'page', title: 'Approved - notification delayed (TEST MODE)', message: 'Easypaisa (simulated) approved the payment but sent no notification. The app confirms it with a status check.' } : { kind: 'page', ...DONE };
    case 'raast':
    default:
      if (action !== 'delay') await inquireAndApply(payment.id, { reason: 'SIMULATOR', force: true });
      return action === 'delay' ? { kind: 'page', title: 'Paid - not yet checked (TEST MODE)', message: 'The simulated Raast payment was captured. The app confirms it with its next status check.' } : { kind: 'page', ...DONE };
  }
}
