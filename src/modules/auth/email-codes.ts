/**
 * 6-digit email codes (EmailToken) - OWNER: AUTH (ARCHITECTURE.md §6).
 *
 * Used for: VERIFY_EMAIL (confirm the account's address), RESET_PASSWORD (forgot password) and
 * CHANGE_EMAIL (confirm a new address). Codes are cryptographically random, valid 15 minutes, 5 attempts,
 * single use, stored only as HMAC-SHA256 (OTP_PEPPER) bound to the token id, purpose and address, and
 * never logged or returned (the dev console email provider prints the email text in development only).
 * Requesting a new code supersedes older ones; one code per 60 s and at most 5 per hour per address.
 */
import { env } from '../../config/env';
import { hmac, randomDigits, timingSafeEqualStr } from '../../lib/crypto';
import { prisma, type EmailToken, type EmailTokenPurpose, type Tx } from '../../lib/db';
import { badRequest, rateLimited, type AppError } from '../../lib/errors';
import { getSetting } from '../../lib/settings';
import { sendEmail } from '../messaging/email';
import type { RenderedEmail } from '../messaging/templates';
import { advisoryXactLock, lockRowForUpdate } from './db-locks';

/** Code lifetime (minutes). */
export const EMAIL_CODE_TTL_MINUTES = 15;
/** Wrong attempts allowed per code. */
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
/** Minimum seconds between two codes to the same address + purpose. */
export const EMAIL_CODE_COOLDOWN_SECONDS = 60;
/** Codes per address + purpose per hour. */
export const EMAIL_CODE_MAX_PER_HOUR = 5;

/** HMAC of a code, bound to the token, purpose and address. */
export function hashEmailCode(tokenId: string, purpose: EmailTokenPurpose, email: string, code: string): string {
  return hmac(env.OTP_PEPPER, `email-code:v1:${purpose}:${tokenId}:${email}:${code}`);
}

/** Result of {@link issueEmailCode}. */
export interface IssuedEmailCode {
  tokenId: string;
  email: string;
  expiresAt: Date;
  resendAvailableAt: Date;
}

/** Input of {@link issueEmailCode}. */
export interface IssueEmailCodeInput {
  email: string;
  purpose: EmailTokenPurpose;
  userId: string | null;
  ip: string | null;
  /** Renders the email for the generated code. */
  render: (code: string, expiresInMinutes: number, supportEmail: string | null) => RenderedEmail;
}

/**
 * Creates a new code (superseding older ones) and emails it. Throws 429 (cooldown / hourly limit),
 * 502/503 when the email provider failed (the code is then discarded - never "sent" when it was not).
 */
export async function issueEmailCode(input: IssueEmailCodeInput): Promise<IssuedEmailCode> {
  const now = new Date();
  const code = randomDigits(6);
  const token = await prisma.$transaction(async (tx) => {
    await advisoryXactLock(tx, `email-code:${input.purpose}:${input.email}`);
    const lastSent = await tx.emailToken.findFirst({
      where: { email: input.email, purpose: input.purpose, sentAt: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { sentAt: true },
    });
    const cooldownEndsAt = lastSent?.sentAt ? lastSent.sentAt.getTime() + EMAIL_CODE_COOLDOWN_SECONDS * 1000 : 0;
    if (cooldownEndsAt > now.getTime()) {
      const seconds = Math.ceil((cooldownEndsAt - now.getTime()) / 1000);
      throw rateLimited(`Please wait ${seconds} seconds before requesting another code.`, seconds);
    }
    const lastHour = await tx.emailToken.count({
      where: { email: input.email, purpose: input.purpose, createdAt: { gt: new Date(now.getTime() - 60 * 60 * 1000) } },
    });
    if (lastHour >= EMAIL_CODE_MAX_PER_HOUR) {
      throw rateLimited('Too many codes were requested for this email address. Please try again in an hour.', 60 * 60);
    }
    // Only the newest code is valid.
    await tx.emailToken.updateMany({
      where: { email: input.email, purpose: input.purpose, consumedAt: null },
      data: { consumedAt: now },
    });
    const created = await tx.emailToken.create({
      data: {
        email: input.email,
        purpose: input.purpose,
        userId: input.userId,
        codeHash: 'pending',
        attempts: 0,
        maxAttempts: EMAIL_CODE_MAX_ATTEMPTS,
        expiresAt: new Date(now.getTime() + EMAIL_CODE_TTL_MINUTES * 60 * 1000),
        ip: input.ip,
      },
    });
    return tx.emailToken.update({
      where: { id: created.id },
      data: { codeHash: hashEmailCode(created.id, input.purpose, input.email, code) },
    });
  });

  const supportEmail = (await getSetting('support.email')) || null;
  const mail = input.render(code, EMAIL_CODE_TTL_MINUTES, supportEmail);
  try {
    const sent = await sendEmail({
      to: input.email,
      ...mail,
      tags: { purpose: input.purpose.toLowerCase() },
      idempotencyKey: `email-token/${token.id}`,
    });
    const sentAt = new Date();
    await prisma.emailToken.update({
      where: { id: token.id },
      data: { sentAt, emailProvider: sent.provider, providerMessageId: sent.messageId.slice(0, 200) },
    });
    return {
      tokenId: token.id,
      email: input.email,
      expiresAt: token.expiresAt,
      resendAvailableAt: new Date(sentAt.getTime() + EMAIL_CODE_COOLDOWN_SECONDS * 1000),
    };
  } catch (error) {
    // Never leave a usable code that was not delivered to the provider.
    await prisma.emailToken.update({ where: { id: token.id }, data: { consumedAt: new Date() } }).catch(() => undefined);
    throw error;
  }
}

/** Why a code was rejected. */
export type EmailCodeFailure = 'INVALID' | 'EXPIRED' | 'BLOCKED' | 'NOT_FOUND';

/** Builds the user-facing error for a rejected code. `generic` hides details (password reset: no enumeration). */
export function emailCodeError(failure: EmailCodeFailure, attemptsLeft: number | null, generic = false): AppError {
  if (generic) {
    const message = failure === 'BLOCKED' ? 'Too many incorrect attempts. Please request a new code.' : 'The code is incorrect or has expired.';
    return badRequest(message, { reason: 'CODE_INVALID', fields: { code: message } });
  }
  switch (failure) {
    case 'INVALID': {
      const left = attemptsLeft ?? 0;
      const message = `That code isn't right. You have ${left} attempt${left === 1 ? '' : 's'} left.`;
      return badRequest(message, { reason: 'CODE_INVALID', attemptsLeft: left, fields: { code: message } });
    }
    case 'EXPIRED':
      return badRequest('This code has expired. Please request a new one.', { reason: 'CODE_EXPIRED', fields: { code: 'This code has expired.' } });
    case 'BLOCKED':
      return badRequest('Too many incorrect attempts. Please request a new code.', { reason: 'CODE_BLOCKED', fields: { code: 'Too many incorrect attempts.' } });
    default:
      return badRequest('This code is no longer valid. Please request a new one.', { reason: 'CODE_NOT_FOUND', fields: { code: 'Please request a new code.' } });
  }
}

/** Which token to check: by address and/or by user. */
export interface ConsumeEmailCodeInput {
  purpose: EmailTokenPurpose;
  code: string;
  email?: string;
  userId?: string;
  /** Uniform error messages (password reset). */
  generic?: boolean;
}

type ConsumeOutcome<T> = { ok: true; value: T } | { ok: false; failure: EmailCodeFailure; attemptsLeft: number | null };

/**
 * Checks the newest active code and, when it matches, consumes it and runs `onValid` in the SAME
 * transaction (if `onValid` throws, nothing is consumed). Wrong attempts are committed before the error
 * is thrown, so the 5-attempt limit cannot be bypassed.
 */
export async function consumeEmailCode<T>(input: ConsumeEmailCodeInput, onValid: (tx: Tx, token: EmailToken) => Promise<T>): Promise<T> {
  const outcome = await prisma.$transaction(async (tx): Promise<ConsumeOutcome<T>> => {
    const now = new Date();
    const candidate = await tx.emailToken.findFirst({
      where: {
        purpose: input.purpose,
        consumedAt: null,
        sentAt: { not: null },
        ...(input.email ? { email: input.email } : {}),
        ...(input.userId ? { userId: input.userId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (!candidate || !(await lockRowForUpdate(tx, 'EmailToken', candidate.id))) return { ok: false, failure: 'NOT_FOUND', attemptsLeft: null };
    const token = await tx.emailToken.findUniqueOrThrow({ where: { id: candidate.id } });
    if (token.consumedAt) return { ok: false, failure: 'NOT_FOUND', attemptsLeft: null };
    if (token.attempts >= token.maxAttempts) return { ok: false, failure: 'BLOCKED', attemptsLeft: 0 };
    if (token.expiresAt.getTime() <= now.getTime()) return { ok: false, failure: 'EXPIRED', attemptsLeft: null };

    const matches = timingSafeEqualStr(hashEmailCode(token.id, token.purpose, token.email, input.code), token.codeHash);
    if (!matches) {
      const attempts = token.attempts + 1;
      await tx.emailToken.update({ where: { id: token.id }, data: { attempts } });
      return attempts >= token.maxAttempts
        ? { ok: false, failure: 'BLOCKED', attemptsLeft: 0 }
        : { ok: false, failure: 'INVALID', attemptsLeft: token.maxAttempts - attempts };
    }
    await tx.emailToken.update({ where: { id: token.id }, data: { consumedAt: now, attempts: token.attempts + 1 } });
    return { ok: true, value: await onValid(tx, token) };
  });
  if (!outcome.ok) throw emailCodeError(outcome.failure, outcome.attemptsLeft, input.generic);
  return outcome.value;
}
