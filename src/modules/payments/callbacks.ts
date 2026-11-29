/**
 * Provider callbacks under /api/v1/payments/callbacks/<provider>/… (ARCHITECTURE.md §7 step 3).
 *
 * Every inbound message is authenticated first (JazzCash pp_SecureHash + pp_Password on IPN; Safepay
 * X-SFPY-SIGNATURE over the raw body; Easypaisa IPN = strict URL validation, it has no signature), logged as a
 * sanitized PaymentEvent (deduplicated), and then ONLY triggers our own server-to-server status inquiry, which
 * decides through applyProviderResult(). Exceptions: a hash-valid report of a cash/OTC method or of a wrong
 * amount/currency is rejected and flagged immediately (it can never be a success).
 * Invalid messages never change state. Simulator-signed messages are accepted only for simulated payments.
 */
import { createHash } from 'node:crypto';

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

import { timingSafeEqualStr } from '../../lib/crypto';
import { prisma, type Payment, type PaymentEventKind } from '../../lib/db';
import { logger } from '../../lib/logger';
import { apiUrl, isPaymentSimulatorEnabled, signPageToken } from './config';
import { inquireAndApply } from './inquiry';
import { patchPaymentNow } from './meta';
import { validateEasypaisaIpnUrl } from './providers/easypaisa/adapter';
import { easypaisaConfigState } from './providers/easypaisa/config';
import { interpretJazzcashTransaction } from './providers/jazzcash/adapter';
import { jazzcashConfigState, type JazzcashConfig } from './providers/jazzcash/config';
import { computeJazzcashHash, verifyJazzcashHash } from './providers/jazzcash/hash';
import { safepayConfigState } from './providers/safepay/config';
import { verifySafepayWebhookSignature } from './providers/safepay/signature';
import { sanitizeProviderPayload } from './sanitize';
import { simEasypaisaConfig, simJazzcashConfig, simSafepayConfig } from './simulator/keys';
import { applyProviderResult, OPEN_STATUSES, successReportProblem } from './state';
import { asRecord, firstStr, settleWithin, str } from './util';

const CALLBACK_RATE_LIMIT = { rateLimit: { max: 1_000, timeWindow: '1 minute' } };

/** Stores an inbound event (sanitized). Returns false when the dedupe key was already seen. */
async function logInbound(input: {
  provider: string;
  kind: PaymentEventKind;
  paymentId: string | null;
  payload: unknown;
  signatureValid: boolean | null;
  dedupeKey?: string | null;
  processingError?: string | null;
  ip: string | null;
}): Promise<boolean> {
  const data = {
    paymentId: input.paymentId,
    provider: input.provider,
    kind: input.kind,
    payload: sanitizeProviderPayload(input.payload),
    signatureValid: input.signatureValid,
    processed: !input.processingError,
    processingError: input.processingError ?? null,
    dedupeKey: input.dedupeKey ?? null,
    ip: input.ip,
  };
  if (!data.dedupeKey) {
    await prisma.paymentEvent.create({ data });
    return true;
  }
  const inserted = await prisma.paymentEvent.createMany({ data: [data], skipDuplicates: true });
  return inserted.count === 1;
}

/** Confirms a payment by server-to-server inquiry (bounded wait; the poller continues on timeout). */
async function confirmByInquiry(paymentId: string): Promise<void> {
  await settleWithin(inquireAndApply(paymentId, { reason: 'CALLBACK', force: true }), 10_000, null);
}

// ---------------------------------------------------------------------------------------------------
// JazzCash
// ---------------------------------------------------------------------------------------------------

function jazzcashConfigFor(payment: Payment): JazzcashConfig | null {
  if (payment.isSimulated) return isPaymentSimulatorEnabled() ? simJazzcashConfig() : null;
  return jazzcashConfigState().config;
}

function formFields(body: unknown): Record<string, unknown> {
  const record = asRecord(body) ?? {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) out[key] = Array.isArray(value) ? value[0] : value;
  return out;
}

/** Handles a JazzCash browser return or IPN. */
export async function handleJazzcashMessage(kind: 'return' | 'ipn', fields: Record<string, unknown>, ip: string | null): Promise<{ payment: Payment | null; accepted: boolean; config: JazzcashConfig | null }> {
  const eventKind: PaymentEventKind = kind === 'ipn' ? 'IPN' : 'CALLBACK';
  const txnRef = str(fields.pp_TxnRefNo);
  const payment = txnRef && /^[A-Za-z0-9./]{1,20}$/.test(txnRef) ? await prisma.payment.findFirst({ where: { provider: 'jazzcash', providerRef: txnRef } }) : null;
  if (!payment) {
    await logInbound({ provider: 'jazzcash', kind: eventKind, paymentId: null, payload: fields, signatureValid: null, processingError: 'UNKNOWN_PAYMENT', ip });
    return { payment: null, accepted: false, config: null };
  }
  const config = jazzcashConfigFor(payment);
  if (!config) {
    await logInbound({ provider: 'jazzcash', kind: eventKind, paymentId: payment.id, payload: fields, signatureValid: null, processingError: 'PROVIDER_NOT_CONFIGURED', ip });
    return { payment, accepted: false, config: null };
  }
  const hashValid = verifyJazzcashHash(config.integritySalt, fields);
  const passwordValid = kind === 'return' || (typeof fields.pp_Password === 'string' && timingSafeEqualStr(fields.pp_Password, config.password));
  const merchantValid = !str(fields.pp_MerchantID) || fields.pp_MerchantID === config.merchantId;
  if (!hashValid || !passwordValid || !merchantValid) {
    logger.warn({ paymentId: payment.id, kind }, 'Rejected a JazzCash message with an invalid hash/credentials');
    await logInbound({ provider: 'jazzcash', kind: eventKind, paymentId: payment.id, payload: fields, signatureValid: false, processingError: 'INVALID_SIGNATURE', ip });
    return { payment, accepted: false, config };
  }
  const result = interpretJazzcashTransaction(fields, config, { trustedChannel: false, eventKind, dedupePrefix: `jazzcash:${kind}`, ip });
  const problem = result.status === 'SUCCEEDED' ? successReportProblem(payment, result) : null;
  if (result.cash || (problem && problem !== 'AMOUNT_NOT_REPORTED')) {
    // A hash-valid report that can never be a success: reject and flag now.
    await applyProviderResult(payment.id, result);
  } else {
    await logInbound({ provider: 'jazzcash', kind: eventKind, paymentId: payment.id, payload: fields, signatureValid: true, dedupeKey: result.event.dedupeKey ?? null, ip });
  }
  await confirmByInquiry(payment.id);
  return { payment, accepted: true, config };
}

function jazzcashAck(config: JazzcashConfig | null, code: string, message: string): Record<string, string> {
  const fields = { pp_ResponseCode: code, pp_ResponseMessage: message };
  return config ? { ...fields, pp_SecureHash: computeJazzcashHash(config.integritySalt, fields) } : fields;
}

// ---------------------------------------------------------------------------------------------------
// Easypaisa
// ---------------------------------------------------------------------------------------------------

/** Handles an Easypaisa IPN (`GET …/ipn?url=…`): validate, log, inquire. */
export async function handleEasypaisaIpn(rawUrl: unknown, ip: string | null): Promise<{ status: number; paymentId: string | null }> {
  const real = easypaisaConfigState().config;
  const sim = isPaymentSimulatorEnabled() ? simEasypaisaConfig() : null;
  let validation = real ? validateEasypaisaIpnUrl(rawUrl, real) : ({ ok: false, reason: 'not configured' } as const);
  let simulated = false;
  if (!validation.ok && sim) {
    const simValidation = validateEasypaisaIpnUrl(rawUrl, sim);
    if (simValidation.ok) {
      validation = simValidation;
      simulated = true;
    }
  }
  const payload = { url: typeof rawUrl === 'string' ? rawUrl.slice(0, 2048) : null };
  if (!validation.ok) {
    logger.warn({ reason: validation.reason }, 'Rejected an Easypaisa IPN URL');
    await logInbound({ provider: 'easypaisa', kind: 'IPN', paymentId: null, payload, signatureValid: false, processingError: `IPN_URL_REJECTED: ${validation.reason}`, ip });
    return { status: 400, paymentId: null };
  }
  const payment = await prisma.payment.findFirst({ where: { provider: 'easypaisa', ref: validation.orderId, isSimulated: simulated } });
  if (!payment) {
    await logInbound({ provider: 'easypaisa', kind: 'IPN', paymentId: null, payload, signatureValid: null, processingError: 'UNKNOWN_PAYMENT', ip });
    return { status: 404, paymentId: null };
  }
  const dedupeKey = `easypaisa:ipn:${createHash('sha256').update(String(rawUrl)).digest('hex')}`;
  await logInbound({ provider: 'easypaisa', kind: 'IPN', paymentId: payment.id, payload, signatureValid: null, dedupeKey, ip });
  await confirmByInquiry(payment.id);
  return { status: 200, paymentId: payment.id };
}

// ---------------------------------------------------------------------------------------------------
// Safepay
// ---------------------------------------------------------------------------------------------------

/** Handles a Safepay webhook (raw body). */
export async function handleSafepayWebhook(rawBody: Buffer, signature: unknown, ip: string | null): Promise<{ status: number; body: Record<string, unknown> }> {
  const state = safepayConfigState();
  const real = state.config;
  const sim = isPaymentSimulatorEnabled() ? simSafepayConfig() : null;
  let check = real ? verifySafepayWebhookSignature(rawBody, signature, [real.webhookSecret, real.webhookSecretPrevious]) : { valid: false, candidate: null, secretIndex: null };
  let simulated = false;
  if (!check.valid && sim) {
    const simCheck = verifySafepayWebhookSignature(rawBody, signature, [sim.webhookSecret]);
    if (simCheck.valid) {
      check = simCheck;
      simulated = true;
    }
  }
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = asRecord(JSON.parse(rawBody.toString('utf8')));
  } catch {
    parsed = null;
  }
  if (!check.valid) {
    logger.warn('Rejected a Safepay webhook with an invalid signature');
    await logInbound({ provider: 'safepay', kind: 'WEBHOOK', paymentId: null, payload: parsed ?? { bytes: rawBody.length }, signatureValid: false, processingError: 'INVALID_SIGNATURE', ip });
    return { status: 400, body: { error: { code: 'INVALID_SIGNATURE', message: 'Invalid signature.' } } };
  }
  const config = simulated ? sim : real;
  const data = asRecord(parsed?.data);
  const tracker = firstStr(data, 'tracker');
  const eventToken = firstStr(parsed, 'token');
  const type = firstStr(parsed, 'type') ?? 'unknown';
  if (!parsed || parsed.merchant_api_key !== config?.apiKey) {
    await logInbound({ provider: 'safepay', kind: 'WEBHOOK', paymentId: null, payload: parsed ?? {}, signatureValid: true, processingError: 'MERCHANT_KEY_MISMATCH', ip });
    return { status: 200, body: { received: true } };
  }
  const payment = tracker ? await prisma.payment.findFirst({ where: { provider: 'safepay', providerTxnId: tracker, isSimulated: simulated } }) : null;
  const fresh = await logInbound({
    provider: 'safepay',
    kind: 'WEBHOOK',
    paymentId: payment?.id ?? null,
    payload: parsed,
    signatureValid: true,
    dedupeKey: eventToken ? `safepay:webhook:${eventToken}` : null,
    processingError: payment ? null : 'UNKNOWN_TRACKER',
    ip,
  });
  if (!fresh) return { status: 200, body: { received: true, duplicate: true } };
  if (!payment) return { status: 200, body: { received: true } };
  if (type === 'payment.failed') {
    // One event per declined attempt; the customer can retry on the same page → never fail the payment here.
    if (OPEN_STATUSES.has(payment.status)) {
      const code = firstStr(data, 'code') ?? firstStr(data, 'category') ?? 'DECLINED';
      await patchPaymentNow(payment.id, {
        lastAttemptFailure: { code: `CARD_${code}`, message: 'Your card was declined. You can try again with another card or choose another method.', at: new Date().toISOString() },
      });
    }
    return { status: 200, body: { received: true } };
  }
  await confirmByInquiry(payment.id);
  return { status: 200, body: { received: true } };
}

// ---------------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------------

function clientIp(req: FastifyRequest): string | null {
  return req.ip ?? null;
}

function returnLocation(payment: Payment | null): string {
  if (!payment) return apiUrl('/pay/return');
  return apiUrl(`/pay/return/${payment.id}?t=${signPageToken('return', payment.id)}`);
}

/** Callback routes (registered under /api/v1/payments/callbacks). */
export const callbackRoutes: FastifyPluginAsync = async (app) => {
  // JazzCash browser return (form POST from JazzCash's page) → always 303 to our return page.
  app.post('/jazzcash/return', { config: CALLBACK_RATE_LIMIT }, async (req: FastifyRequest, reply: FastifyReply) => {
    const { payment } = await handleJazzcashMessage('return', formFields(req.body), clientIp(req));
    return reply.code(303).header('cache-control', 'no-store').redirect(returnLocation(payment), 303);
  });

  // JazzCash IPN (JSON or form).
  app.post('/jazzcash/ipn', { config: CALLBACK_RATE_LIMIT }, async (req: FastifyRequest, reply: FastifyReply) => {
    const { payment, accepted, config } = await handleJazzcashMessage('ipn', formFields(req.body), clientIp(req));
    if (!payment) return reply.code(404).send(jazzcashAck(null, '109', 'Transaction does not exist.'));
    if (!accepted) return reply.code(400).send(jazzcashAck(config, '115', 'Invalid hash received'));
    return reply.code(200).send(jazzcashAck(config, '000', 'IPN received successfully'));
  });

  // Easypaisa IPN: GET ?url=<order-status URL> - a trigger only.
  app.get('/easypaisa/ipn', { config: CALLBACK_RATE_LIMIT }, async (req: FastifyRequest, reply: FastifyReply) => {
    const query = asRecord(req.query) ?? {};
    const { status } = await handleEasypaisaIpn(query.url, clientIp(req));
    return reply.code(status).type('text/plain; charset=utf-8').send(status === 200 ? 'OK' : 'REJECTED');
  });

  // Safepay webhooks: the raw body is needed for the HMAC, so JSON is parsed as a Buffer in this scope only.
  await app.register(async (scope) => {
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 256 * 1024 }, (_req, body, done) => done(null, body));
    scope.post('/safepay/webhook', { config: CALLBACK_RATE_LIMIT }, async (req: FastifyRequest, reply: FastifyReply) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
      const result = await handleSafepayWebhook(raw, req.headers['x-sfpy-signature'], clientIp(req));
      return reply.code(result.status).send(result.body);
    });
  });
};
