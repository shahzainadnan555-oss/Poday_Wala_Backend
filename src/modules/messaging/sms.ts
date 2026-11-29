/**
 * SMS sending - OWNER: AUTH. Other slices call {@link sendSms} through `src/modules/messaging`.
 *
 *   const sent = await sendSms({ to: '+923001234567', body: 'Poday Wala: ...', purpose: 'TRANSACTIONAL' });
 *   // → { provider: 'veevo', providerMessageId: '4d6a6b31', status: 'QUEUED', ... }
 *
 * Adapters (docs/integrations/messaging.md §2): `veevo` (Veevo Tech SMS API v3, primary, local routes),
 * `twilio` (Programmable Messaging, fallback) and `console` (development only: prints the message to
 * the API log and keeps it in the dev outbox).
 *
 * Rules:
 * - Resolves only once a provider ACCEPTED the message ("Code sent"); delivery is confirmed later by
 *   delivery-report webhooks (./delivery.ts). Never claims delivery.
 * - Primary failure that is provider-side (transport error, timeout, balance, routing, credentials) →
 *   the fallback is tried once in the same request (same text, Twilio `Attempt=2`). Input errors
 *   (invalid number, text too long) are not retried.
 * - Every provider failed → 502 PROVIDER_ERROR ({@link SmsSendError}); no provider configured → 503.
 * - The message text and API keys are never logged (only the console provider prints the text, in dev).
 * - A daily cap on fallback sends (setting `sms.fallbackDailyLimit`, default 200, 0 disables the
 *   fallback) bounds the cost of the expensive international route.
 */
import { env } from '../../config/env';
import { randomHex } from '../../lib/crypto';
import { prisma, type SmsDeliveryStatus } from '../../lib/db';
import { AppError, badRequest, providerNotConfigured } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { maskPhone, normalizePkMobile, PK_MOBILE_MESSAGE } from '../../lib/phone';
import { getSetting } from '../../lib/settings';
import { getMessagingConfig, type MessagingConfig, type SmsProviderKey, type TwilioConfig, type VeevoConfig } from './config';
import { recordDevMessage } from './outbox';

/** Why an SMS is sent (OTPs get a validity period so expired codes are not delivered late). */
export type SmsPurpose = 'OTP' | 'TRANSACTIONAL';

/** Input of {@link sendSms}. */
export interface SendSmsInput {
  /** Pakistani mobile number in any accepted format (normalised to E.164). */
  to: string;
  /** Plain text (GSM-7 keeps it to one segment up to 160 characters). */
  body: string;
  purpose?: SmsPurpose;
  /** Seconds the message is useful; providers that support it drop it afterwards (Twilio ValidityPeriod). */
  validitySeconds?: number;
  /** Try the fallback provider first (e.g. a resend after the primary did not deliver). */
  preferFallback?: boolean;
}

/** One provider attempt (for diagnostics; never contains the message text). */
export interface SmsAttempt {
  provider: SmsProviderKey;
  ok: boolean;
  /** Provider error code, e.g. "VEEVO_INSUFFICIENT_BALANCE", "TWILIO_21408", "TIMEOUT". */
  errorCode: string | null;
}

/** Result of {@link sendSms}: the provider accepted the message (delivery is not confirmed yet). */
export interface SendSmsResult {
  provider: SmsProviderKey;
  providerMessageId: string;
  status: Extract<SmsDeliveryStatus, 'QUEUED' | 'SENT'>;
  acceptedAt: Date;
  /** True when the configured fallback provider carried the message. */
  usedFallback: boolean;
  segments: number;
  /** Estimated cost in whole PKR from the owner's settings (null = unknown / not a real SMS). */
  costPkr: number | null;
  attempts: SmsAttempt[];
}

/** 502 PROVIDER_ERROR thrown when no provider accepted the message. `attempts` is for logs/records only. */
export class SmsSendError extends AppError {
  readonly attempts: SmsAttempt[];

  constructor(attempts: SmsAttempt[]) {
    super('PROVIDER_ERROR', "We couldn't send the SMS right now. Please try again in a few minutes.", {
      statusCode: 502,
      details: { reason: 'SMS_NOT_SENT' },
    });
    this.name = 'SmsSendError';
    this.attempts = attempts;
  }

  /** The provider tried last (null when none could be tried). */
  get lastProvider(): SmsProviderKey | null {
    return this.attempts.at(-1)?.provider ?? null;
  }

  /** The last provider error code. */
  get lastErrorCode(): string | null {
    return this.attempts.at(-1)?.errorCode ?? null;
  }
}

/** Maximum SMS text length we send (Veevo rejects > 800 characters; 4 GSM segments = 612). */
export const MAX_SMS_LENGTH = 612;

const USER_AGENT = 'poday-wala-api/1.0';

type AdapterMessage = { to: string; body: string; purpose: SmsPurpose; validitySeconds?: number; attempt: number };
type AdapterOutcome =
  | { ok: true; providerMessageId: string; status: 'QUEUED' | 'SENT' }
  | { ok: false; retryable: boolean; errorCode: string };

// ---------------------------------------------------------------------------------------------------
// Segments & cost
// ---------------------------------------------------------------------------------------------------

const GSM7_BASIC = new Set(
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà",
);
const GSM7_EXTENDED = new Set('^{}\\[~]|€\f');

/** Number of SMS segments a text needs (GSM-7: 160 / 153 per part; otherwise UCS-2: 70 / 67). */
export function smsSegments(text: string): number {
  let units = 0;
  let gsm = true;
  for (const char of text) {
    if (GSM7_BASIC.has(char)) units += 1;
    else if (GSM7_EXTENDED.has(char)) units += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (gsm) return units <= 160 ? 1 : Math.ceil(units / 153);
  return text.length <= 70 ? 1 : Math.ceil(text.length / 67);
}

async function numericSetting(key: string): Promise<number | null> {
  const value = await getSetting<number | null>(key, null);
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Cost estimate in whole PKR: primary → `sms.costPerMessagePkr`, fallback → `sms.fallbackCostPerMessagePkr`. */
async function estimateCostPkr(provider: SmsProviderKey, config: MessagingConfig, segments: number): Promise<number | null> {
  if (provider === 'console') return null;
  const perMessage = provider === config.sms.primary ? await getSetting('sms.costPerMessagePkr') : await numericSetting('sms.fallbackCostPerMessagePkr');
  if (perMessage === null || perMessage === undefined) return null;
  return Math.round(perMessage * segments);
}

async function fallbackCapReached(provider: SmsProviderKey): Promise<boolean> {
  const raw = await getSetting<number>('sms.fallbackDailyLimit', 200);
  const limit = Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 200;
  if (limit === 0) return true;
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const sent = await prisma.otpRequest.count({ where: { smsProvider: provider, sentAt: { gte: since } } });
  return sent >= limit;
}

// ---------------------------------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------------------------------

function transportFailure(error: unknown): AdapterOutcome {
  const name = error instanceof Error ? error.name : '';
  return { ok: false, retryable: true, errorCode: name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'TRANSPORT_ERROR' };
}

function sendViaConsole(message: AdapterMessage): AdapterOutcome {
  recordDevMessage({ channel: 'sms', to: message.to, body: message.body });
  // Development only (the console provider cannot be selected in production): the text is printed so
  // developers can read OTP codes in the API log.
  logger.info({ channel: 'sms', provider: 'console', purpose: message.purpose }, `[DEV SMS - not really sent] to ${message.to}: ${message.body}`);
  return { ok: true, providerMessageId: `console-${randomHex(12)}`, status: 'QUEUED' };
}

/** Veevo ERROR_FILTER values caused by our input - retrying another provider would not help. */
const VEEVO_INPUT_ERRORS = new Set(['INVALID_NUMBER', 'RECEIVER_NUMBER_MISSING', 'SMS_TEXT_MISSING', 'CONTENT_TOO_LONG', 'UNSUPPORTED_COUNTRY', 'INVALID_ISO_CODE']);

interface VeevoResponse {
  STATUS?: unknown;
  MESSAGE_ID?: unknown;
  ERROR_FILTER?: unknown;
  ERROR_CODE?: unknown;
  NETWORK_NAME?: unknown;
}

async function sendViaVeevo(config: VeevoConfig, message: AdapterMessage, timeoutMs: number): Promise<AdapterOutcome> {
  const payload: Record<string, string> = { apikey: config.apiKey, receivernum: message.to, textmessage: message.body };
  if (config.senderId) payload.sendernum = config.senderId;
  if (config.headerId) payload.header = config.headerId;

  let response: Response;
  try {
    // Always POST JSON so the API key never appears in URLs / access logs.
    response = await fetch(`${config.baseUrl}/sendsms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': USER_AGENT },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return transportFailure(error);
  }
  let data: VeevoResponse | null = null;
  try {
    const json: unknown = await response.json();
    data = json && typeof json === 'object' ? (json as VeevoResponse) : null;
  } catch {
    data = null;
  }
  if (!response.ok || !data) return { ok: false, retryable: true, errorCode: `VEEVO_HTTP_${response.status}` };

  // Veevo answers errors with HTTP 200 - the body is the source of truth.
  const messageId = typeof data.MESSAGE_ID === 'number' ? String(data.MESSAGE_ID) : typeof data.MESSAGE_ID === 'string' ? data.MESSAGE_ID.trim() : '';
  if (data.STATUS === 'SUCCESSFUL' && messageId) {
    if (typeof data.NETWORK_NAME === 'string' && data.NETWORK_NAME) logger.debug({ network: data.NETWORK_NAME }, 'Veevo accepted SMS');
    return { ok: true, providerMessageId: messageId.slice(0, 100), status: 'QUEUED' };
  }
  const filter = typeof data.ERROR_FILTER === 'string' && data.ERROR_FILTER.trim() ? data.ERROR_FILTER.trim() : 'UNKNOWN_ERROR';
  if (typeof data.ERROR_CODE === 'string' && data.ERROR_CODE) logger.warn({ veevoErrorFilter: filter, veevoTrace: data.ERROR_CODE }, 'Veevo rejected SMS');
  return { ok: false, retryable: !VEEVO_INPUT_ERRORS.has(filter), errorCode: `VEEVO_${filter.replace(/\s+/g, '_').toUpperCase()}` };
}

/** Twilio error codes caused by the destination/input (another provider would fail the same way). */
const TWILIO_NON_RETRYABLE = new Set([21211, 21610, 21614]);

/** The StatusCallback URL Twilio posts delivery reports to (also the URL its signature covers). */
export function twilioStatusCallbackUrl(): string {
  return `${env.PUBLIC_API_URL}/api/v1/auth/sms/status/twilio`;
}

async function sendViaTwilio(config: TwilioConfig, message: AdapterMessage, timeoutMs: number): Promise<AdapterOutcome> {
  const form = new URLSearchParams();
  form.set('To', message.to);
  form.set('Body', message.body);
  if (config.messagingServiceSid) form.set('MessagingServiceSid', config.messagingServiceSid);
  else if (config.from) form.set('From', config.from);
  // Delivery reports only when we can verify their signature and Twilio can reach us (https).
  if (config.authToken && env.PUBLIC_API_URL.startsWith('https://')) form.set('StatusCallback', twilioStatusCallbackUrl());
  if (message.validitySeconds) form.set('ValidityPeriod', String(Math.min(36_000, Math.max(5, Math.round(message.validitySeconds)))));
  if (message.attempt > 1) form.set('Attempt', String(message.attempt));

  const credentials = config.apiKeySid && config.apiKeySecret ? `${config.apiKeySid}:${config.apiKeySecret}` : `${config.accountSid}:${config.authToken ?? ''}`;
  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}/Accounts/${config.accountSid}/Messages.json`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(credentials).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
        'user-agent': USER_AGENT,
      },
      body: form.toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return transportFailure(error);
  }
  let data: Record<string, unknown> | null = null;
  try {
    const json: unknown = await response.json();
    data = json && typeof json === 'object' ? (json as Record<string, unknown>) : null;
  } catch {
    data = null;
  }
  if (response.ok && data) {
    const sid = typeof data.sid === 'string' ? data.sid : '';
    if (/^(SM|MM)[0-9a-fA-F]{32}$/.test(sid)) {
      return { ok: true, providerMessageId: sid, status: data.status === 'sent' ? 'SENT' : 'QUEUED' };
    }
    return { ok: false, retryable: true, errorCode: 'TWILIO_UNEXPECTED_RESPONSE' };
  }
  const code = data && typeof data.code === 'number' ? data.code : null;
  return {
    ok: false,
    retryable: code === null || !TWILIO_NON_RETRYABLE.has(code),
    errorCode: code === null ? `TWILIO_HTTP_${response.status}` : `TWILIO_${code}`,
  };
}

async function dispatch(provider: SmsProviderKey, config: MessagingConfig, message: AdapterMessage): Promise<AdapterOutcome> {
  switch (provider) {
    case 'console':
      return sendViaConsole(message);
    case 'veevo':
      return config.sms.veevo ? sendViaVeevo(config.sms.veevo, message, config.sms.timeoutMs) : { ok: false, retryable: true, errorCode: 'NOT_CONFIGURED' };
    case 'twilio':
      return config.sms.twilio ? sendViaTwilio(config.sms.twilio, message, config.sms.timeoutMs) : { ok: false, retryable: true, errorCode: 'NOT_CONFIGURED' };
    default:
      return { ok: false, retryable: true, errorCode: 'UNKNOWN_PROVIDER' };
  }
}

// ---------------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------------

/**
 * Sends an SMS to a Pakistani mobile number through the configured provider(s). Resolves when a
 * provider accepted the message. Throws 400 (invalid number/text), 503 PROVIDER_NOT_CONFIGURED or
 * 502 PROVIDER_ERROR ({@link SmsSendError}).
 */
export async function sendSms(input: SendSmsInput): Promise<SendSmsResult> {
  const to = normalizePkMobile(input.to);
  if (!to) throw badRequest(PK_MOBILE_MESSAGE, { fields: { phone: PK_MOBILE_MESSAGE } });
  const body = input.body.trim();
  if (!body) throw badRequest('The SMS text is empty.');
  if (body.length > MAX_SMS_LENGTH) throw badRequest(`The SMS text is longer than ${MAX_SMS_LENGTH} characters.`);
  const purpose = input.purpose ?? 'TRANSACTIONAL';

  const config = getMessagingConfig();
  const { primary, fallback } = config.sms;
  if (!primary && !fallback) {
    throw providerNotConfigured("Text messages can't be sent right now. Please use another sign-in method or try again later.", {
      reason: 'SMS_NOT_CONFIGURED',
    });
  }
  const order = [...new Set((input.preferFallback && fallback ? [fallback, primary] : [primary, fallback]).filter((p): p is SmsProviderKey => p !== null))];
  const segments = smsSegments(body);
  const attempts: SmsAttempt[] = [];

  for (const provider of order) {
    if (provider === fallback && (await fallbackCapReached(provider))) {
      attempts.push({ provider, ok: false, errorCode: 'FALLBACK_DAILY_LIMIT' });
      logger.error({ provider }, 'SMS fallback daily limit reached - fallback skipped (raise sms.fallbackDailyLimit or fix the primary provider)');
      continue;
    }
    const outcome = await dispatch(provider, config, {
      to,
      body,
      purpose,
      validitySeconds: input.validitySeconds,
      attempt: attempts.length + 1,
    });
    if (outcome.ok) {
      attempts.push({ provider, ok: true, errorCode: null });
      return {
        provider,
        providerMessageId: outcome.providerMessageId,
        status: outcome.status,
        acceptedAt: new Date(),
        usedFallback: provider === fallback,
        segments,
        costPkr: await estimateCostPkr(provider, config, segments),
        attempts,
      };
    }
    attempts.push({ provider, ok: false, errorCode: outcome.errorCode });
    logger.warn({ provider, errorCode: outcome.errorCode, to: maskPhone(to), purpose }, 'SMS provider did not accept the message');
    if (!outcome.retryable) break;
  }
  throw new SmsSendError(attempts);
}
