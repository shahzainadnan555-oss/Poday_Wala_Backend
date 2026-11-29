/**
 * Email + password authentication - OWNER: AUTH (ARCHITECTURE.md §6).
 *
 * register → AuthResult (email unverified) + verification code; login (generic "Incorrect email or
 * password", throttling + temporary lockout, clear "reset your password" for invalidated passwords);
 * email verification request/confirm; forgot password (always 200, no enumeration, constant response
 * time - the work runs in the background); reset (revokes every session, signs in); change/set password.
 * Passwords: argon2id via src/lib/auth/passwords.ts.
 */
import type { FastifyRequest } from 'fastify';

import { audit } from '../../lib/audit';
import { hashPassword, verifyPassword } from '../../lib/auth/passwords';
import { issueSession, revokeAllSessions, sessionMetaFromRequest } from '../../lib/auth/tokens';
import { isUniqueViolation, prisma, type Tx } from '../../lib/db';
import { badRequest, conflict, forbidden, unauthorized } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { getSetting } from '../../lib/settings';
import { runInBackground } from '../messaging/background';
import { sendEmail } from '../messaging/email';
import { passwordResetCodeEmail, passwordResetUnavailableEmail, verifyEmailCodeEmail } from '../messaging/templates';
import { loadMeDTO, type MeDTO } from '../users/dto';
import { consumeEmailCode, emailCodeError, issueEmailCode, type IssuedEmailCode } from './email-codes';
import { accountSuspendedError, emailOwnership, factorUserSelect } from './policy';
import { notifySecurityEvent, securityContext, sendWelcomeEmail } from './security';
import { buildAuthResult, type AuthResultDTO } from './session-service';
import { assertLoginAllowed, assertPasswordCheckAllowed, recordLoginFailure, recordPasswordCheckFailure } from './throttle';

const INVALID_CREDENTIALS = 'Incorrect email or password.';

/** Hash used to spend the same time on unknown accounts as on real ones (timing-safe "no such user"). */
let dummyHash: Promise<string> | null = null;
function timingDummyHash(): Promise<string> {
  dummyHash ??= hashPassword('timing-equaliser-not-a-real-password-1');
  return dummyHash;
}

/** Marks the account's email (and EMAIL identity) verified. */
async function markEmailVerified(tx: Tx, userId: string, email: string, now: Date): Promise<void> {
  await tx.user.update({ where: { id: userId }, data: { emailVerifiedAt: now } });
  await tx.authIdentity.upsert({
    where: { provider_providerUserId: { provider: 'EMAIL', providerUserId: email } },
    create: { userId, provider: 'EMAIL', providerUserId: email, email, verifiedAt: now },
    update: { userId, email, verifiedAt: now },
  });
}

/** `emailVerification` block returned by register / verify-request. */
export interface EmailVerificationDTO {
  email: string;
  /** False when the email provider failed - show "We couldn't send the code" and offer a retry. */
  sent: boolean;
  expiresAt: string | null;
  resendAvailableAt: string | null;
}

function verificationDTO(email: string, issued: IssuedEmailCode | null): EmailVerificationDTO {
  return {
    email,
    sent: issued !== null,
    expiresAt: issued?.expiresAt.toISOString() ?? null,
    resendAvailableAt: issued?.resendAvailableAt.toISOString() ?? null,
  };
}

function sendVerificationCode(userId: string, email: string, name: string | null, ip: string | null): Promise<IssuedEmailCode> {
  return issueEmailCode({
    email,
    purpose: 'VERIFY_EMAIL',
    userId,
    ip,
    render: (code, minutes, supportEmail) => verifyEmailCodeEmail({ name, code, expiresInMinutes: minutes, supportEmail }),
  });
}

// ---------------------------------------------------------------------------------------------------
// Register & login
// ---------------------------------------------------------------------------------------------------

/** POST /auth/email/register → AuthResult + emailVerification. */
export async function register(req: FastifyRequest, input: { name: string; email: string; password: string }): Promise<AuthResultDTO & { emailVerification: EmailVerificationDTO }> {
  const taken = () =>
    conflict('An account with this email already exists. Sign in, or reset your password if you forgot it.', {
      reason: 'EMAIL_TAKEN',
      fields: { email: 'An account with this email already exists.' },
    });
  if (await prisma.user.findUnique({ where: { email: input.email }, select: { id: true } })) throw taken();

  const passwordHash = await hashPassword(input.password);
  const meta = sessionMetaFromRequest(req);
  let created: { userId: string; tokens: AuthResultDTO['tokens'] };
  try {
    created = await prisma.$transaction(async (tx) => {
      const now = new Date();
      const user = await tx.user.create({
        data: {
          name: input.name,
          email: input.email,
          passwordHash,
          passwordChangedAt: now,
          roles: ['CUSTOMER'],
          activeRole: 'CUSTOMER',
          lastLoginAt: now,
          identities: { create: { provider: 'EMAIL', providerUserId: input.email, email: input.email, verifiedAt: null, lastUsedAt: now } },
        },
        select: { id: true, roles: true, status: true },
      });
      const issued = await issueSession(user, meta, tx);
      return { userId: user.id, tokens: issued.tokens };
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw taken();
    throw error;
  }

  let issued: IssuedEmailCode | null = null;
  try {
    issued = await sendVerificationCode(created.userId, input.email, input.name, req.ip ?? null);
  } catch (error) {
    logger.warn({ err: error, userId: created.userId }, 'Verification email could not be sent after registration');
  }
  const result = await buildAuthResult(created.userId, created.tokens, true);
  return { ...result, emailVerification: verificationDTO(input.email, issued) };
}

/** POST /auth/email/login → AuthResult. */
export async function login(req: FastifyRequest, input: { email: string; password: string }): Promise<AuthResultDTO> {
  const context = securityContext(req);
  const user = await prisma.user.findUnique({
    where: { email: input.email },
    select: { id: true, roles: true, status: true, passwordHash: true, passwordInvalidatedAt: true, lastLoginAt: true, passwordChangedAt: true },
  });
  const resetAt = [user?.lastLoginAt, user?.passwordChangedAt].filter((d): d is Date => d instanceof Date).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
  const subject = { userId: user?.id ?? null, email: input.email, resetAt };
  await assertLoginAllowed(subject, context.ip);

  const passwordOk = await verifyPassword(user?.passwordHash ?? (await timingDummyHash()), input.password);
  if (!user || !user.passwordHash || !passwordOk || user.status === 'DELETED') {
    await recordLoginFailure(subject, context);
    throw unauthorized(INVALID_CREDENTIALS, { reason: 'INVALID_CREDENTIALS' });
  }
  // The person proved the password: now it is safe to explain why they cannot continue.
  if (user.passwordInvalidatedAt) {
    throw forbidden('For your security this password no longer works. Reset your password, or sign in with Google, Apple or your mobile number.', {
      reason: 'PASSWORD_RESET_REQUIRED',
    });
  }
  if (user.status === 'SUSPENDED') throw accountSuspendedError();

  const meta = sessionMetaFromRequest(req);
  const tokens = await prisma.$transaction(async (tx) => {
    const now = new Date();
    await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: now } });
    await tx.authIdentity.updateMany({ where: { userId: user.id, provider: 'EMAIL' }, data: { lastUsedAt: now } });
    return (await issueSession(user, meta, tx)).tokens;
  });
  return buildAuthResult(user.id, tokens, false);
}

// ---------------------------------------------------------------------------------------------------
// Email verification
// ---------------------------------------------------------------------------------------------------

/** POST /auth/email/verify/request (signed in) → emailVerification. */
export async function requestEmailVerification(req: FastifyRequest, userId: string): Promise<EmailVerificationDTO> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true, email: true, emailVerifiedAt: true } });
  if (!user.email) throw badRequest('Add an email address to your account first.', { reason: 'NO_EMAIL' });
  if (user.emailVerifiedAt) throw conflict('Your email address is already verified.', { reason: 'EMAIL_ALREADY_VERIFIED' });
  const issued = await sendVerificationCode(userId, user.email, user.name, req.ip ?? null);
  return verificationDTO(user.email, issued);
}

/** POST /auth/email/verify/confirm { code } (signed in) → MeDTO. */
export async function confirmEmailVerification(req: FastifyRequest, userId: string, code: string): Promise<MeDTO> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true, emailVerifiedAt: true } });
  if (!user.email) throw badRequest('Add an email address to your account first.', { reason: 'NO_EMAIL' });
  if (user.emailVerifiedAt) return loadMeDTO(userId); // idempotent
  const context = securityContext(req);
  await consumeEmailCode({ purpose: 'VERIFY_EMAIL', email: user.email, userId, code }, async (tx, token) => {
    const fresh = await tx.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
    if (fresh.email !== token.email) throw emailCodeError('NOT_FOUND', null);
    await markEmailVerified(tx, userId, token.email, new Date());
    await audit({ actorUserId: userId, action: 'auth.email.verify', entityType: 'User', entityId: userId, ip: context.ip, userAgent: context.userAgent }, tx);
  });
  sendWelcomeEmail(userId);
  return loadMeDTO(userId);
}

// ---------------------------------------------------------------------------------------------------
// Forgot / reset / change password
// ---------------------------------------------------------------------------------------------------

/**
 * POST /auth/password/forgot. Returns immediately (always the same response); the lookup and the email
 * run in the background so neither the body nor the timing reveals whether the account exists.
 */
export function forgotPassword(req: FastifyRequest, email: string): void {
  const ip = req.ip ?? null;
  runInBackground('password-forgot', async () => {
    const user = await prisma.user.findUnique({ where: { email }, select: { id: true, name: true, status: true, ...factorUserSelect } });
    if (!user || user.status !== 'ACTIVE') return;
    const supportEmail = (await getSetting('support.email')) || null;

    if (emailOwnership(user) === 'UNVERIFIED_PROTECTED') {
      // The address was never confirmed on an account that has another verified sign-in method: a code
      // sent here must not unlock that account (it may belong to someone else). Explain instead - at most hourly.
      const recent = await prisma.auditLog.count({
        where: { action: 'auth.password.reset_unavailable', entityType: 'User', entityId: user.id, createdAt: { gt: new Date(Date.now() - 60 * 60 * 1000) } },
      });
      if (recent > 0) return;
      await audit({ actorUserId: null, action: 'auth.password.reset_unavailable', entityType: 'User', entityId: user.id, ip });
      await sendEmail({ to: email, ...passwordResetUnavailableEmail({ supportEmail }), tags: { purpose: 'reset_unavailable' } });
      return;
    }
    try {
      await issueEmailCode({
        email,
        purpose: 'RESET_PASSWORD',
        userId: user.id,
        ip,
        render: (code, minutes, support) => passwordResetCodeEmail({ name: user.name, code, expiresInMinutes: minutes, supportEmail: support }),
      });
    } catch (error) {
      // Cooldown / hourly limits and provider failures are silent here (no account enumeration).
      logger.info({ errorCode: (error as { code?: unknown }).code, userId: user.id }, 'Password reset code not sent');
    }
  });
}

/** POST /auth/password/reset { email, code, newPassword } → AuthResult (all other sessions revoked). */
export async function resetPassword(req: FastifyRequest, input: { email: string; code: string; newPassword: string }): Promise<AuthResultDTO> {
  const passwordHash = await hashPassword(input.newPassword);
  const meta = sessionMetaFromRequest(req);
  const context = securityContext(req);
  const result = await consumeEmailCode({ purpose: 'RESET_PASSWORD', email: input.email, code: input.code, generic: true }, async (tx, token) => {
    const user = await tx.user.findUnique({
      where: { email: input.email },
      select: { id: true, roles: true, status: true, ...factorUserSelect },
    });
    if (!user || user.id !== token.userId || user.status === 'DELETED') throw emailCodeError('INVALID', null, true);
    if (user.status === 'SUSPENDED') throw accountSuspendedError();
    if (emailOwnership(user) === 'UNVERIFIED_PROTECTED') throw emailCodeError('INVALID', null, true);
    const now = new Date();
    await tx.user.update({
      where: { id: user.id },
      data: { passwordHash, passwordChangedAt: now, passwordInvalidatedAt: null, lastLoginAt: now },
    });
    // The code proves the person controls the address.
    if (!user.emailVerifiedAt) await markEmailVerified(tx, user.id, input.email, now);
    await tx.emailToken.updateMany({ where: { email: input.email, purpose: 'RESET_PASSWORD', consumedAt: null }, data: { consumedAt: now } });
    const revoked = await revokeAllSessions(user.id, 'PASSWORD_RESET', {}, tx);
    await audit(
      { actorUserId: user.id, action: 'auth.password.reset', entityType: 'User', entityId: user.id, after: { revokedSessions: revoked }, ip: context.ip, userAgent: context.userAgent },
      tx,
    );
    const issued = await issueSession(user, meta, tx);
    return { userId: user.id, tokens: issued.tokens, firstVerification: !user.emailVerifiedAt };
  });
  notifySecurityEvent({ userId: result.userId, event: 'PASSWORD_RESET', context });
  if (result.firstVerification) sendWelcomeEmail(result.userId);
  return buildAuthResult(result.userId, result.tokens, false);
}

/**
 * POST /auth/password/change { currentPassword?, newPassword } (signed in) → MeDTO.
 * With a usable password the current one is required; setting a FIRST password requires a verified email
 * (that is the sign-in name). Other devices are signed out; this one stays signed in.
 */
export async function changePassword(req: FastifyRequest, auth: { userId: string; sessionId: string }, input: { currentPassword?: string; newPassword: string }): Promise<MeDTO> {
  const context = securityContext(req);
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: auth.userId },
    select: { email: true, emailVerifiedAt: true, passwordHash: true, passwordInvalidatedAt: true, passwordChangedAt: true },
  });
  const usablePassword = user.passwordHash && !user.passwordInvalidatedAt ? user.passwordHash : null;

  if (usablePassword) {
    if (!input.currentPassword) {
      throw badRequest('Enter your current password.', { reason: 'CURRENT_PASSWORD_REQUIRED', fields: { currentPassword: 'Enter your current password.' } });
    }
    await assertPasswordCheckAllowed(auth.userId, context.ip, user.passwordChangedAt);
    if (!(await verifyPassword(usablePassword, input.currentPassword))) {
      await recordPasswordCheckFailure(auth.userId, context);
      throw badRequest('Your current password is incorrect.', { reason: 'CURRENT_PASSWORD_INCORRECT', fields: { currentPassword: 'Your current password is incorrect.' } });
    }
    if (await verifyPassword(usablePassword, input.newPassword)) {
      throw badRequest('Choose a new password that is different from your current one.', { reason: 'PASSWORD_UNCHANGED', fields: { newPassword: 'Use a different password.' } });
    }
  } else if (!user.email || !user.emailVerifiedAt) {
    throw forbidden('Verify your email address first - you will sign in with it and your new password.', { reason: 'EMAIL_VERIFICATION_REQUIRED' });
  }

  const passwordHash = await hashPassword(input.newPassword);
  await prisma.$transaction(async (tx) => {
    const now = new Date();
    await tx.user.update({ where: { id: auth.userId }, data: { passwordHash, passwordChangedAt: now, passwordInvalidatedAt: null } });
    if (user.email) {
      await tx.authIdentity.upsert({
        where: { provider_providerUserId: { provider: 'EMAIL', providerUserId: user.email } },
        create: { userId: auth.userId, provider: 'EMAIL', providerUserId: user.email, email: user.email, verifiedAt: user.emailVerifiedAt },
        update: {},
      });
    }
    const revoked = await revokeAllSessions(auth.userId, usablePassword ? 'PASSWORD_CHANGED' : 'PASSWORD_SET', { exceptSessionId: auth.sessionId }, tx);
    await audit(
      {
        actorUserId: auth.userId,
        action: usablePassword ? 'auth.password.change' : 'auth.password.set',
        entityType: 'User',
        entityId: auth.userId,
        after: { revokedOtherSessions: revoked },
        ip: context.ip,
        userAgent: context.userAgent,
      },
      tx,
    );
  });
  notifySecurityEvent({ userId: auth.userId, event: usablePassword ? 'PASSWORD_CHANGED' : 'PASSWORD_SET', context });
  return loadMeDTO(auth.userId);
}
