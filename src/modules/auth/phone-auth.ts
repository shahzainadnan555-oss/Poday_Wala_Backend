/**
 * Phone sign-in and phone verification on top of the OTP service - OWNER: AUTH.
 *
 *   LOGIN         → find the account of the phone or create one (roles [CUSTOMER], phone verified,
 *                   PHONE identity) → AuthResult (isNewUser).
 *   VERIFY_PHONE  → attach / replace the signed-in user's verified phone (409 when another account owns it)
 *                   → MeDTO.
 */
import type { FastifyRequest } from 'fastify';

import { audit } from '../../lib/audit';
import { issueSession, sessionMetaFromRequest } from '../../lib/auth/tokens';
import { isUniqueViolation, prisma, type Tx } from '../../lib/db';
import { conflict } from '../../lib/errors';
import { maskPhone } from '../../lib/phone';
import { loadMeDTO, type MeDTO } from '../users/dto';
import { consumeOtp } from './otp';
import { assertCanSignIn } from './policy';
import { notifySecurityEvent, securityContext } from './security';
import { buildAuthResult, type AuthResultDTO } from './session-service';

/** 409 when the phone belongs to another account. */
export function phoneInUseError() {
  return conflict('This mobile number is already used by another Poday Wala account. Sign in with it instead, or use a different number.', {
    reason: 'PHONE_IN_USE',
  });
}

async function upsertPhoneIdentity(tx: Tx, userId: string, phone: string, now: Date): Promise<void> {
  await tx.authIdentity.deleteMany({ where: { userId, provider: 'PHONE', NOT: { providerUserId: phone } } });
  await tx.authIdentity.upsert({
    where: { provider_providerUserId: { provider: 'PHONE', providerUserId: phone } },
    create: { userId, provider: 'PHONE', providerUserId: phone, verifiedAt: now, lastUsedAt: now },
    update: { userId, verifiedAt: now, lastUsedAt: now },
  });
}

async function withUniqueRetry<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    // Two first sign-ins for the same phone at the same time: the loser re-runs and finds the account.
    if (isUniqueViolation(error)) return run();
    throw error;
  }
}

/** POST /auth/otp/verify for a LOGIN request. */
export async function verifyLoginOtp(req: FastifyRequest, input: { otpRequestId: string; code: string; name?: string }): Promise<AuthResultDTO> {
  const meta = sessionMetaFromRequest(req);
  const result = await withUniqueRetry(() =>
    consumeOtp({ otpRequestId: input.otpRequestId, code: input.code, authUserId: req.user?.id ?? null }, async (tx, request) => {
      if (request.purpose !== 'LOGIN') throw conflict('This code was requested to verify a number, not to sign in.', { reason: 'OTP_PURPOSE_MISMATCH' });
      const now = new Date();
      const existing = await tx.user.findUnique({
        where: { phone: request.phone },
        select: { id: true, roles: true, status: true, phoneVerifiedAt: true },
      });
      if (existing) {
        assertCanSignIn(existing);
        await tx.user.update({
          where: { id: existing.id },
          data: { lastLoginAt: now, ...(existing.phoneVerifiedAt ? {} : { phoneVerifiedAt: now }) },
        });
        await upsertPhoneIdentity(tx, existing.id, request.phone, now);
        const issued = await issueSession(existing, meta, tx);
        return { userId: existing.id, tokens: issued.tokens, isNewUser: false };
      }
      const created = await tx.user.create({
        data: {
          phone: request.phone,
          phoneVerifiedAt: now,
          name: input.name ?? null,
          roles: ['CUSTOMER'],
          activeRole: 'CUSTOMER',
          lastLoginAt: now,
          identities: { create: { provider: 'PHONE', providerUserId: request.phone, verifiedAt: now, lastUsedAt: now } },
        },
        select: { id: true, roles: true, status: true },
      });
      await tx.otpRequest.update({ where: { id: request.id }, data: { userId: created.id } });
      const issued = await issueSession(created, meta, tx);
      return { userId: created.id, tokens: issued.tokens, isNewUser: true };
    }),
  );
  return buildAuthResult(result.userId, result.tokens, result.isNewUser);
}

/** POST /auth/otp/verify for a VERIFY_PHONE request (signed in). */
export async function verifyPhoneOtp(req: FastifyRequest, input: { otpRequestId: string; code: string; userId: string }): Promise<MeDTO> {
  const context = securityContext(req);
  const outcome = await withUniqueRetry(() =>
    consumeOtp({ otpRequestId: input.otpRequestId, code: input.code, authUserId: input.userId }, async (tx, request) => {
      if (request.purpose !== 'VERIFY_PHONE') throw conflict('This code was requested to sign in. Request a new code to verify your number.', { reason: 'OTP_PURPOSE_MISMATCH' });
      const owner = await tx.user.findUnique({ where: { phone: request.phone }, select: { id: true } });
      if (owner && owner.id !== input.userId) throw phoneInUseError();
      const me = await tx.user.findUniqueOrThrow({ where: { id: input.userId }, select: { phone: true, phoneVerifiedAt: true } });
      const now = new Date();
      const previousPhone = me.phone && me.phone !== request.phone && me.phoneVerifiedAt ? me.phone : null;
      await tx.user.update({ where: { id: input.userId }, data: { phone: request.phone, phoneVerifiedAt: now } });
      await upsertPhoneIdentity(tx, input.userId, request.phone, now);
      await audit(
        {
          actorUserId: input.userId,
          action: previousPhone ? 'auth.phone.change' : 'auth.phone.verify',
          entityType: 'User',
          entityId: input.userId,
          before: previousPhone ? { phone: maskPhone(previousPhone) } : null,
          after: { phone: maskPhone(request.phone) },
          ip: context.ip,
          userAgent: context.userAgent,
        },
        tx,
      );
      return { previousPhone, phone: request.phone };
    }),
  );
  if (outcome.previousPhone) {
    notifySecurityEvent({ userId: input.userId, event: 'PHONE_CHANGED', newValue: maskPhone(outcome.phone), context });
  }
  return loadMeDTO(input.userId);
}

/** Pre-check for VERIFY_PHONE requests (avoids sending an SMS that could never be used). */
export async function assertPhoneAttachable(userId: string, phone: string): Promise<void> {
  const owner = await prisma.user.findUnique({ where: { phone }, select: { id: true, phoneVerifiedAt: true } });
  if (!owner) return;
  if (owner.id !== userId) throw phoneInUseError();
  if (owner.phoneVerifiedAt) {
    throw conflict('This mobile number is already verified on your account.', { reason: 'PHONE_ALREADY_VERIFIED' });
  }
}
