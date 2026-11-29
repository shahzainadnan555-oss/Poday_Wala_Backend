/**
 * Phone OTP (SMS) - OWNER: AUTH (ARCHITECTURE.md §6).
 *
 * - 6-digit cryptographically random code, stored only as HMAC-SHA256 (OTP_PEPPER) bound to the request
 *   id and phone; never logged (except by the dev console SMS provider) and never returned.
 * - Expiry, resend cooldown, attempts and limits come from owner settings: otp.expirySeconds (300),
 *   otp.resendCooldownSeconds (60), otp.maxAttempts (5), otp.maxPerPhonePerHour (5),
 *   otp.maxPerIpPerHour (20) and otp.maxPerPhonePerDay (10, AUTH addition).
 * - Limit checks + insert run under a per-phone advisory lock; verification runs under a row lock, so codes
 *   are single use and wrong attempts are counted exactly (BLOCKED after the maximum).
 * - "Code sent" only after a provider accepted the SMS. If every provider fails the request becomes FAILED
 *   and the caller gets 502 PROVIDER_ERROR.
 * - A resend creates a NEW request (new code) and supersedes the previous one; it prefers the fallback SMS
 *   provider when the previous message was not confirmed delivered by the primary.
 */
import { env } from '../../config/env';
import { hmac, randomDigits, timingSafeEqualStr } from '../../lib/crypto';
import { prisma, type Db, type OtpPurpose, type OtpRequest, type Tx } from '../../lib/db';
import { AppError, badRequest, notFound, rateLimited } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { maskPhone } from '../../lib/phone';
import { getSetting } from '../../lib/settings';
import { getMessagingConfig } from '../messaging/config';
import { sendSms, SmsSendError } from '../messaging/sms';
import { otpSmsText } from '../messaging/templates';
import { advisoryXactLock, lockRowForUpdate } from './db-locks';

/** Response of POST /auth/otp/request and /auth/otp/resend. */
export interface OtpRequestDTO {
  otpRequestId: string;
  purpose: OtpPurpose;
  /** e.g. "+92 300 ****567" */
  maskedPhone: string;
  /** ISO-8601 UTC */
  expiresAt: string;
  /** ISO-8601 UTC - when "Resend code" may be used. */
  resendAvailableAt: string;
}

/** Response of GET /auth/otp/:otpRequestId (for the "Code sent" screen). */
export interface OtpStatusDTO extends OtpRequestDTO {
  status: OtpRequest['status'];
  deliveryStatus: OtpRequest['deliveryStatus'];
  attemptsLeft: number;
}

/** Effective OTP settings. */
export interface OtpSettings {
  expirySeconds: number;
  cooldownSeconds: number;
  maxAttempts: number;
  maxPerPhonePerHour: number;
  maxPerIpPerHour: number;
  maxPerPhonePerDay: number;
}

/** Reads the OTP settings (cached 30 s by src/lib/settings.ts). */
export async function otpSettings(): Promise<OtpSettings> {
  const [expirySeconds, cooldownSeconds, maxAttempts, maxPerPhonePerHour, maxPerIpPerHour, perDay] = await Promise.all([
    getSetting('otp.expirySeconds'),
    getSetting('otp.resendCooldownSeconds'),
    getSetting('otp.maxAttempts'),
    getSetting('otp.maxPerPhonePerHour'),
    getSetting('otp.maxPerIpPerHour'),
    getSetting<number>('otp.maxPerPhonePerDay', 10),
  ]);
  const maxPerPhonePerDay = Number.isFinite(perDay) && perDay >= 1 ? Math.floor(perDay) : 10;
  return { expirySeconds, cooldownSeconds, maxAttempts, maxPerPhonePerHour, maxPerIpPerHour, maxPerPhonePerDay };
}

/** HMAC of an OTP, bound to the request id and phone. */
export function hashOtp(otpRequestId: string, phone: string, code: string): string {
  return hmac(env.OTP_PEPPER, `otp:v1:${otpRequestId}:${phone}:${code}`);
}

function toRequestDTO(request: Pick<OtpRequest, 'id' | 'purpose' | 'phone' | 'expiresAt' | 'sentAt' | 'createdAt'>, cooldownSeconds: number): OtpRequestDTO {
  const base = request.sentAt ?? request.createdAt;
  return {
    otpRequestId: request.id,
    purpose: request.purpose,
    maskedPhone: maskPhone(request.phone),
    expiresAt: request.expiresAt.toISOString(),
    resendAvailableAt: new Date(base.getTime() + cooldownSeconds * 1000).toISOString(),
  };
}

const HOUR = 60 * 60 * 1000;

/** Input of {@link requestOtp}. */
export interface RequestOtpInput {
  phone: string;
  purpose: OtpPurpose;
  /** The signed-in user (required for VERIFY_PHONE) or the existing account of the phone (LOGIN). */
  userId: string | null;
  ip: string | null;
  userAgent: string | null;
  /** Resend: the request this one replaces. */
  supersedes?: Pick<OtpRequest, 'id' | 'resendCount'> | null;
  preferFallback?: boolean;
}

/** Creates an OTP request and sends the SMS. Throws 429 (limits), 502 (not sent) or 503 (SMS not configured). */
export async function requestOtp(input: RequestOtpInput): Promise<OtpRequestDTO> {
  const settings = await otpSettings();
  const code = randomDigits(6);

  const request = await prisma.$transaction(async (tx) => {
    await advisoryXactLock(tx, `otp:${input.phone}`);
    const now = Date.now();

    const lastAccepted = await tx.otpRequest.findFirst({
      where: { phone: input.phone, sentAt: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { sentAt: true },
    });
    const cooldownEndsAt = lastAccepted?.sentAt ? lastAccepted.sentAt.getTime() + settings.cooldownSeconds * 1000 : 0;
    if (cooldownEndsAt > now) {
      const seconds = Math.ceil((cooldownEndsAt - now) / 1000);
      throw rateLimited(`Please wait ${seconds} seconds before requesting another code.`, seconds);
    }

    const [phoneHour, phoneDay, ipHour] = await Promise.all([
      tx.otpRequest.findMany({ where: { phone: input.phone, createdAt: { gt: new Date(now - HOUR) } }, select: { createdAt: true }, orderBy: { createdAt: 'asc' } }),
      tx.otpRequest.count({ where: { phone: input.phone, createdAt: { gt: new Date(now - 24 * HOUR) } } }),
      input.ip ? tx.otpRequest.findMany({ where: { ip: input.ip, createdAt: { gt: new Date(now - HOUR) } }, select: { createdAt: true }, orderBy: { createdAt: 'asc' } }) : Promise.resolve([]),
    ]);
    const retryAfter = (rows: Array<{ createdAt: Date }>, limit: number) => {
      const oldestCounted = rows[rows.length - limit];
      return oldestCounted ? Math.max(1, Math.ceil((oldestCounted.createdAt.getTime() + HOUR - now) / 1000)) : 3600;
    };
    if (phoneHour.length >= settings.maxPerPhonePerHour) {
      throw rateLimited('Too many codes were requested for this number. Please try again later.', retryAfter(phoneHour, settings.maxPerPhonePerHour));
    }
    if (phoneDay >= settings.maxPerPhonePerDay) {
      throw rateLimited('Too many codes were requested for this number today. Please try again tomorrow or use another sign-in method.', 6 * 3600);
    }
    if (ipHour.length >= settings.maxPerIpPerHour) {
      throw rateLimited('Too many codes were requested from your network. Please try again later.', retryAfter(ipHour, settings.maxPerIpPerHour));
    }

    if (input.supersedes) {
      await tx.otpRequest.updateMany({ where: { id: input.supersedes.id, status: 'PENDING' }, data: { status: 'EXPIRED' } });
    }
    const created = await tx.otpRequest.create({
      data: {
        phone: input.phone,
        purpose: input.purpose,
        codeHash: 'pending',
        userId: input.userId,
        attempts: 0,
        maxAttempts: settings.maxAttempts,
        resendCount: input.supersedes ? input.supersedes.resendCount + 1 : 0,
        expiresAt: new Date(now + settings.expirySeconds * 1000),
        status: 'PENDING',
        ip: input.ip,
        userAgent: input.userAgent ? input.userAgent.slice(0, 512) : null,
        deliveryStatus: 'QUEUED',
      },
    });
    return tx.otpRequest.update({ where: { id: created.id }, data: { codeHash: hashOtp(created.id, input.phone, code) } });
  });

  try {
    const sent = await sendSms({
      to: input.phone,
      body: otpSmsText(code, settings.expirySeconds / 60),
      purpose: 'OTP',
      validitySeconds: settings.expirySeconds,
      preferFallback: input.preferFallback,
    });
    const updated = await prisma.otpRequest.update({
      where: { id: request.id },
      data: {
        smsProvider: sent.provider,
        providerMessageId: sent.providerMessageId,
        deliveryStatus: sent.status,
        sentAt: sent.acceptedAt,
        costPkr: sent.costPkr,
        deliveryError: null,
      },
    });
    return toRequestDTO(updated, settings.cooldownSeconds);
  } catch (error) {
    const smsError = error instanceof SmsSendError ? error : null;
    await prisma.otpRequest
      .update({
        where: { id: request.id },
        data: {
          status: 'FAILED',
          deliveryStatus: 'FAILED',
          smsProvider: smsError?.lastProvider ?? getMessagingConfig().sms.primary ?? null,
          deliveryError: (smsError?.attempts.map((a) => `${a.provider}:${a.errorCode ?? 'ERROR'}`).join(', ') ?? (error instanceof AppError ? error.code : 'SEND_FAILED')).slice(0, 200),
        },
      })
      .catch((updateError: unknown) => logger.error({ err: updateError, otpRequestId: request.id }, 'Could not mark OTP request as failed'));
    if (error instanceof SmsSendError) {
      throw new AppError('PROVIDER_ERROR', "We couldn't send the code right now. Please try again in a few minutes.", {
        statusCode: 502,
        details: { reason: 'SMS_NOT_SENT' },
        cause: error,
      });
    }
    throw error;
  }
}

/** Loads a request the caller may act on (VERIFY_PHONE requests belong to their user only). */
async function loadOwnRequest(otpRequestId: string, authUserId: string | null, db: Db = prisma): Promise<OtpRequest> {
  const request = await db.otpRequest.findUnique({ where: { id: otpRequestId } });
  if (!request || (request.purpose === 'VERIFY_PHONE' && request.userId !== authUserId)) {
    throw notFound("We couldn't find this verification request. Please request a new code.");
  }
  return request;
}

/** POST /auth/otp/resend: new code for the same phone/purpose (cooldown + limits apply). */
export async function resendOtp(input: { otpRequestId: string; authUserId: string | null; ip: string | null; userAgent: string | null }): Promise<OtpRequestDTO> {
  const previous = await loadOwnRequest(input.otpRequestId, input.authUserId);
  if (previous.status === 'VERIFIED') {
    throw badRequest('This number was already verified with this code. Please start again.', { reason: 'OTP_ALREADY_USED' });
  }
  const { primary, fallback } = getMessagingConfig().sms;
  // Prefer the other provider when the primary did not confirm delivery of the previous message.
  const preferFallback = Boolean(fallback) && previous.deliveryStatus !== 'DELIVERED' && (previous.smsProvider === primary || previous.smsProvider === null);
  return requestOtp({
    phone: previous.phone,
    purpose: previous.purpose,
    userId: previous.userId,
    ip: input.ip,
    userAgent: input.userAgent,
    supersedes: previous,
    preferFallback,
  });
}

/** GET /auth/otp/:otpRequestId - status for the "Code sent" screen (never includes the code). */
export async function getOtpStatus(otpRequestId: string, authUserId: string | null): Promise<OtpStatusDTO> {
  const settings = await otpSettings();
  const request = await loadOwnRequest(otpRequestId, authUserId);
  const expired = request.status === 'PENDING' && request.expiresAt.getTime() <= Date.now();
  return {
    ...toRequestDTO(request, settings.cooldownSeconds),
    status: expired ? 'EXPIRED' : request.status,
    deliveryStatus: request.deliveryStatus,
    attemptsLeft: Math.max(0, request.maxAttempts - request.attempts),
  };
}

type OtpFailure = 'OTP_INVALID' | 'OTP_BLOCKED' | 'OTP_EXPIRED' | 'OTP_SUPERSEDED' | 'OTP_ALREADY_USED' | 'OTP_NOT_SENT';

function otpError(failure: OtpFailure, attemptsLeft: number): AppError {
  const messages: Record<OtpFailure, string> = {
    OTP_INVALID: `That code isn't right. You have ${attemptsLeft} attempt${attemptsLeft === 1 ? '' : 's'} left.`,
    OTP_BLOCKED: 'Too many incorrect attempts. Please request a new code.',
    OTP_EXPIRED: 'This code has expired. Please request a new one.',
    OTP_SUPERSEDED: 'A newer code was sent to your phone. Please enter the latest code.',
    OTP_ALREADY_USED: 'This code has already been used. Please request a new one.',
    OTP_NOT_SENT: "This code wasn't sent. Please request a new one.",
  };
  const message = messages[failure];
  return badRequest(message, { reason: failure, ...(failure === 'OTP_INVALID' ? { attemptsLeft } : {}), fields: { code: message } });
}

type ConsumeOutcome<T> = { ok: true; value: T } | { ok: false; failure: OtpFailure; attemptsLeft: number };

/**
 * Verifies a code under a row lock. On success the request is consumed (VERIFIED) and `onValid` runs in
 * the same transaction (if it throws, nothing is consumed). Wrong attempts are committed before the
 * error is thrown.
 */
export async function consumeOtp<T>(
  input: { otpRequestId: string; code: string; authUserId: string | null },
  onValid: (tx: Tx, request: OtpRequest) => Promise<T>,
): Promise<T> {
  const outcome = await prisma.$transaction(async (tx): Promise<ConsumeOutcome<T>> => {
    if (!(await lockRowForUpdate(tx, 'OtpRequest', input.otpRequestId))) {
      throw notFound("We couldn't find this verification request. Please request a new code.");
    }
    const request = await loadOwnRequest(input.otpRequestId, input.authUserId, tx);
    const now = new Date();
    const attemptsLeft = Math.max(0, request.maxAttempts - request.attempts);
    switch (request.status) {
      case 'VERIFIED':
        return { ok: false, failure: 'OTP_ALREADY_USED', attemptsLeft };
      case 'BLOCKED':
        return { ok: false, failure: 'OTP_BLOCKED', attemptsLeft: 0 };
      case 'FAILED':
        return { ok: false, failure: 'OTP_NOT_SENT', attemptsLeft };
      case 'EXPIRED':
        return { ok: false, failure: request.expiresAt.getTime() > now.getTime() ? 'OTP_SUPERSEDED' : 'OTP_EXPIRED', attemptsLeft };
      default:
        break;
    }
    if (!request.sentAt) return { ok: false, failure: 'OTP_NOT_SENT', attemptsLeft };
    if (request.expiresAt.getTime() <= now.getTime()) {
      await tx.otpRequest.update({ where: { id: request.id }, data: { status: 'EXPIRED' } });
      return { ok: false, failure: 'OTP_EXPIRED', attemptsLeft };
    }
    if (request.attempts >= request.maxAttempts) {
      await tx.otpRequest.update({ where: { id: request.id }, data: { status: 'BLOCKED' } });
      return { ok: false, failure: 'OTP_BLOCKED', attemptsLeft: 0 };
    }

    const attempts = request.attempts + 1;
    if (!timingSafeEqualStr(hashOtp(request.id, request.phone, input.code), request.codeHash)) {
      const blocked = attempts >= request.maxAttempts;
      await tx.otpRequest.update({ where: { id: request.id }, data: { attempts, ...(blocked ? { status: 'BLOCKED' as const } : {}) } });
      return blocked ? { ok: false, failure: 'OTP_BLOCKED', attemptsLeft: 0 } : { ok: false, failure: 'OTP_INVALID', attemptsLeft: request.maxAttempts - attempts };
    }
    const consumed = await tx.otpRequest.updateMany({
      where: { id: request.id, status: 'PENDING', consumedAt: null },
      data: { attempts, status: 'VERIFIED', consumedAt: now },
    });
    if (consumed.count !== 1) return { ok: false, failure: 'OTP_ALREADY_USED', attemptsLeft };
    return { ok: true, value: await onValid(tx, { ...request, attempts, status: 'VERIFIED', consumedAt: now }) };
  });
  if (!outcome.ok) throw otpError(outcome.failure, outcome.attemptsLeft);
  return outcome.value;
}
