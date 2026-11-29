/**
 * Auth routes - OWNER: AUTH. Prefix /api/v1/auth. Full contract: docs/api/auth.md.
 *
 *   GET  /providers                     sign-in methods available right now (+ TEST MODE flags)
 *   POST /otp/request                   { phone, purpose: LOGIN|VERIFY_PHONE } → OtpRequestDTO (VERIFY_PHONE needs auth)
 *   POST /otp/resend                    { otpRequestId } → OtpRequestDTO
 *   GET  /otp/:otpRequestId             → OtpStatusDTO (delivery status for the "Code sent" screen)
 *   POST /otp/verify                    { otpRequestId, code, name? } → AuthResult (LOGIN) | MeDTO (VERIFY_PHONE)
 *   POST /email/register                { name, email, password } → 201 AuthResult + emailVerification
 *   POST /email/login                   { email, password } → AuthResult
 *   POST /email/verify/request          (auth) → emailVerification
 *   POST /email/verify/confirm          (auth) { code } → MeDTO
 *   POST /password/forgot               { email } → 200 always (no account enumeration)
 *   POST /password/reset                { email, code, newPassword } → AuthResult (every other session revoked)
 *   POST /password/change               (auth) { currentPassword?, newPassword } → MeDTO
 *   POST /google                        { idToken } → AuthResult
 *   POST /apple                         { identityToken, fullName?, nonce? } → AuthResult
 *   POST /refresh                       { refreshToken } → AuthResult (rotation + reuse detection)
 *   POST /logout                        { refreshToken? } (+ bearer) → 204
 *   POST /logout-all                    (auth) { keepCurrent? } → { revokedSessions }
 *
 * Strict per-route rate limits on top of the DB-backed OTP / email-code / password limits.
 */
import type { FastifyPluginAsync } from 'fastify';

import { PASSWORD_RULE_MESSAGE } from '../../lib/auth/passwords';
import { authUser, optionalAuth, requireAuth } from '../../lib/auth/guards';
import { prisma } from '../../lib/db';
import { notFound, unauthorized } from '../../lib/errors';
import { parseBody, parseParams } from '../../lib/http';
import { emailIsLive, getMessagingConfig, smsIsLive } from '../messaging/config';
import { verifyAppleIdentityToken } from './apple';
import { appleAuthConfig, googleAuthConfig } from './config';
import { changePassword, confirmEmailVerification, forgotPassword, login, register, requestEmailVerification, resetPassword } from './email-auth';
import { signInWithFederatedProfile } from './federated';
import { verifyGoogleIdToken } from './google';
import './jobs';
import { getOtpStatus, otpSettings, requestOtp, resendOtp } from './otp';
import { assertPhoneAttachable, verifyLoginOtp, verifyPhoneOtp } from './phone-auth';
import {
  appleBody,
  changePasswordBody,
  emailVerifyConfirmBody,
  forgotPasswordBody,
  googleBody,
  loginBody,
  logoutAllBody,
  logoutBody,
  otpRequestBody,
  otpResendBody,
  otpStatusParams,
  otpVerifyBody,
  refreshBody,
  registerBody,
  resetPasswordBody,
} from './schemas';
import { logout, logoutAll, refreshSession } from './session-service';

/**
 * Route-level flood limits per client IP (in-memory per instance). They are deliberately looser than the
 * owner-tunable DB-backed policies (otp.* settings, email-code and password throttles) because many
 * Pakistani mobile users share one carrier-grade NAT address; the DB limits are the real policy.
 */
const LIMITS = {
  otpRequest: { max: 30, timeWindow: '10 minutes' },
  otpVerify: { max: 60, timeWindow: '10 minutes' },
  otpStatus: { max: 600, timeWindow: '10 minutes' },
  register: { max: 30, timeWindow: '1 hour' },
  login: { max: 60, timeWindow: '15 minutes' },
  emailCode: { max: 20, timeWindow: '15 minutes' },
  emailConfirm: { max: 40, timeWindow: '15 minutes' },
  forgot: { max: 20, timeWindow: '15 minutes' },
  reset: { max: 30, timeWindow: '15 minutes' },
  passwordChange: { max: 20, timeWindow: '15 minutes' },
  federated: { max: 60, timeWindow: '10 minutes' },
  refresh: { max: 120, timeWindow: '1 minute' },
  logout: { max: 60, timeWindow: '1 minute' },
} as const;

const authRoutes: FastifyPluginAsync = async (app) => {
  // ---------------------------------------------------------------------------------------------
  // Discovery
  // ---------------------------------------------------------------------------------------------
  app.get('/providers', async (_req, reply) => {
    const messaging = getMessagingConfig();
    const google = googleAuthConfig();
    const apple = appleAuthConfig();
    const settings = await otpSettings();
    void reply.header('cache-control', 'public, max-age=60');
    return {
      phone: {
        enabled: messaging.sms.primary !== null || messaging.sms.fallback !== null,
        /** Development console provider: codes are printed in the API log - show a "TEST MODE" label. */
        testMode: !smsIsLive(messaging),
        codeLength: 6,
        expirySeconds: settings.expirySeconds,
        resendCooldownSeconds: settings.cooldownSeconds,
      },
      email: {
        enabled: true,
        /** Emails can currently be delivered (false = sign-up works but codes cannot be emailed). */
        deliveryAvailable: messaging.email.provider !== null,
        testMode: !emailIsLive(messaging),
        codeLength: 6,
        codeExpiryMinutes: 15,
      },
      google: { enabled: google !== null, webClientId: google?.webClientId ?? null, iosClientId: google?.iosClientId ?? null },
      apple: { enabled: apple !== null, platforms: ['ios'] },
      passwordPolicy: { minLength: 8, maxLength: 128, requiresLetter: true, requiresNumber: true, message: PASSWORD_RULE_MESSAGE },
    };
  });

  // ---------------------------------------------------------------------------------------------
  // Phone OTP
  // ---------------------------------------------------------------------------------------------
  app.post('/otp/request', { preHandler: optionalAuth, config: { rateLimit: LIMITS.otpRequest } }, async (req) => {
    const body = parseBody(otpRequestBody, req);
    let userId: string | null = null;
    if (body.purpose === 'VERIFY_PHONE') {
      if (!req.user) throw unauthorized('Please sign in to verify your mobile number.', { reason: 'MISSING_TOKEN' });
      userId = req.user.id;
      await assertPhoneAttachable(userId, body.phone);
    } else {
      userId = (await prisma.user.findUnique({ where: { phone: body.phone }, select: { id: true } }))?.id ?? null;
    }
    return requestOtp({ phone: body.phone, purpose: body.purpose, userId, ip: req.ip ?? null, userAgent: req.headers['user-agent'] ?? null });
  });

  app.post('/otp/resend', { preHandler: optionalAuth, config: { rateLimit: LIMITS.otpRequest } }, async (req) => {
    const body = parseBody(otpResendBody, req);
    return resendOtp({ otpRequestId: body.otpRequestId, authUserId: req.user?.id ?? null, ip: req.ip ?? null, userAgent: req.headers['user-agent'] ?? null });
  });

  app.get('/otp/:otpRequestId', { preHandler: optionalAuth, config: { rateLimit: LIMITS.otpStatus } }, async (req) => {
    const { otpRequestId } = parseParams(otpStatusParams, req);
    return getOtpStatus(otpRequestId, req.user?.id ?? null);
  });

  app.post('/otp/verify', { preHandler: optionalAuth, config: { rateLimit: LIMITS.otpVerify } }, async (req) => {
    const body = parseBody(otpVerifyBody, req);
    const request = await prisma.otpRequest.findUnique({ where: { id: body.otpRequestId }, select: { purpose: true, userId: true } });
    if (!request) throw notFound("We couldn't find this verification request. Please request a new code.");
    if (request.purpose === 'VERIFY_PHONE') {
      if (!req.user) throw unauthorized('Please sign in to verify your mobile number.', { reason: 'MISSING_TOKEN' });
      return verifyPhoneOtp(req, { otpRequestId: body.otpRequestId, code: body.code, userId: req.user.id });
    }
    return verifyLoginOtp(req, { otpRequestId: body.otpRequestId, code: body.code, name: body.name });
  });

  // ---------------------------------------------------------------------------------------------
  // Email + password
  // ---------------------------------------------------------------------------------------------
  app.post('/email/register', { config: { rateLimit: LIMITS.register } }, async (req, reply) => {
    const body = parseBody(registerBody, req);
    return reply.code(201).send(await register(req, body));
  });

  app.post('/email/login', { config: { rateLimit: LIMITS.login } }, async (req) => {
    const body = parseBody(loginBody, req);
    return login(req, body);
  });

  app.post('/email/verify/request', { preHandler: requireAuth, config: { rateLimit: LIMITS.emailCode } }, async (req) => {
    return requestEmailVerification(req, authUser(req).id);
  });

  app.post('/email/verify/confirm', { preHandler: requireAuth, config: { rateLimit: LIMITS.emailConfirm } }, async (req) => {
    const body = parseBody(emailVerifyConfirmBody, req);
    return confirmEmailVerification(req, authUser(req).id, body.code);
  });

  app.post('/password/forgot', { config: { rateLimit: LIMITS.forgot } }, async (req) => {
    const body = parseBody(forgotPasswordBody, req);
    forgotPassword(req, body.email);
    return {
      ok: true,
      message: 'If an account uses this email address, we have sent a 6-digit code to it. The code expires in 15 minutes.',
    };
  });

  app.post('/password/reset', { config: { rateLimit: LIMITS.reset } }, async (req) => {
    const body = parseBody(resetPasswordBody, req);
    return resetPassword(req, body);
  });

  app.post('/password/change', { preHandler: requireAuth, config: { rateLimit: LIMITS.passwordChange } }, async (req) => {
    const body = parseBody(changePasswordBody, req);
    const me = authUser(req);
    return changePassword(req, { userId: me.id, sessionId: me.sessionId }, body);
  });

  // ---------------------------------------------------------------------------------------------
  // Google / Apple
  // ---------------------------------------------------------------------------------------------
  app.post('/google', { config: { rateLimit: LIMITS.federated } }, async (req) => {
    const body = parseBody(googleBody, req);
    return signInWithFederatedProfile(req, await verifyGoogleIdToken(body.idToken));
  });

  app.post('/apple', { config: { rateLimit: LIMITS.federated } }, async (req) => {
    const body = parseBody(appleBody, req);
    const profile = await verifyAppleIdentityToken({ identityToken: body.identityToken, nonce: body.nonce, fullName: body.fullName });
    return signInWithFederatedProfile(req, profile);
  });

  // ---------------------------------------------------------------------------------------------
  // Sessions
  // ---------------------------------------------------------------------------------------------
  app.post('/refresh', { config: { rateLimit: LIMITS.refresh } }, async (req) => {
    const body = parseBody(refreshBody, req);
    return refreshSession(body.refreshToken, req);
  });

  app.post('/logout', { config: { rateLimit: LIMITS.logout } }, async (req, reply) => {
    const body = parseBody(logoutBody, req);
    await logout(req, body.refreshToken);
    return reply.code(204).send();
  });

  app.post('/logout-all', { preHandler: requireAuth, config: { rateLimit: LIMITS.logout } }, async (req) => {
    const body = parseBody(logoutAllBody, req);
    const me = authUser(req);
    return { revokedSessions: await logoutAll(req, { id: me.id, sessionId: me.sessionId }, body.keepCurrent) };
  });
};

export default authRoutes;
