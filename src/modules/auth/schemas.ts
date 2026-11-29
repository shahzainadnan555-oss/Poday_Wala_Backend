/**
 * Request schemas of the auth routes - OWNER: AUTH. Unknown keys are stripped (zod default).
 */
import { z } from 'zod';

import { passwordPolicyProblem, PASSWORD_RULE_MESSAGE } from '../../lib/auth/passwords';
import { zId } from '../../lib/http';
import { zPkMobile } from '../../lib/phone';

/** Lower-cased, trimmed email address. */
export const zEmail = z.string().trim().toLowerCase().max(254, 'Enter a valid email address.').pipe(z.email({ error: 'Enter a valid email address.' }));

/**
 * A person's display name (any script, e.g. Urdu). Control characters and bidi override/isolate marks
 * (spoofing) are removed; zero-width (non-)joiners used by Urdu/Arabic script are kept.
 */
export const zPersonName = z
  .string({ error: 'Enter your name.' })
  .transform((value) => value.replace(/[\p{Cc}‪-‮⁦-⁩]/gu, '').replace(/\s+/g, ' ').trim())
  .pipe(z.string().min(2, 'Enter your name (at least 2 characters).').max(80, 'Use at most 80 characters.'));

/** New password: policy of ARCHITECTURE.md §6 (≥ 8 characters with a letter and a number, ≤ 128). Not trimmed. */
export const zNewPassword = z.string({ error: PASSWORD_RULE_MESSAGE }).superRefine((value, ctx) => {
  const problem = passwordPolicyProblem(value);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});

/** An existing password as typed by the user (never policy-checked, never trimmed). */
export const zPassword = z.string({ error: 'Enter your password.' }).min(1, 'Enter your password.').max(256, 'Incorrect email or password.');

/** A 6-digit code (OTP / email code). */
export const zCode = z.string({ error: 'Enter the 6-digit code.' }).trim().regex(/^\d{6}$/, 'Enter the 6-digit code.');

/** A compact JWS (three base64url segments) - Google ID token / Apple identity token. */
export const zJwt = z
  .string({ error: 'The sign-in token is missing.' })
  .trim()
  .min(20, 'The sign-in token is not valid.')
  .max(8192, 'The sign-in token is not valid.')
  .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, 'The sign-in token is not valid.');

// ---- OTP ----
export const otpRequestBody = z.object({
  phone: zPkMobile,
  purpose: z.enum(['LOGIN', 'VERIFY_PHONE']).default('LOGIN'),
});
export const otpResendBody = z.object({ otpRequestId: zId });
export const otpVerifyBody = z.object({
  otpRequestId: zId,
  code: zCode,
  /** Name for a NEW account created by this sign-in (ignored for existing accounts). */
  name: zPersonName.optional(),
});
export const otpStatusParams = z.object({ otpRequestId: zId });

// ---- Email + password ----
export const registerBody = z.object({ name: zPersonName, email: zEmail, password: zNewPassword });
export const loginBody = z.object({ email: zEmail, password: zPassword });
export const emailVerifyConfirmBody = z.object({ code: zCode });
export const forgotPasswordBody = z.object({ email: zEmail });
export const resetPasswordBody = z.object({ email: zEmail, code: zCode, newPassword: zNewPassword });
export const changePasswordBody = z.object({
  currentPassword: z.string().max(256).optional(),
  newPassword: zNewPassword,
});

// ---- Federated ----
export const googleBody = z.object({ idToken: zJwt });
export const appleBody = z.object({
  identityToken: zJwt,
  /** Only sent by iOS on the FIRST authorization - used for new accounts. */
  fullName: z
    .object({
      givenName: z.string().trim().max(60).nullish(),
      familyName: z.string().trim().max(60).nullish(),
    })
    .nullish(),
  /** The raw nonce whose SHA-256 (hex) the app passed to Apple; required if the token carries a nonce. */
  nonce: z.string().trim().min(8).max(256).optional(),
});

// ---- Sessions ----
export const refreshBody = z.object({ refreshToken: z.string({ error: 'The refresh token is missing.' }).trim().min(20).max(256) });
export const logoutBody = z.object({ refreshToken: z.string().trim().min(20).max(256).optional() });
export const logoutAllBody = z.object({
  /** Keep the current device signed in ("sign out other devices"). Default false. */
  keepCurrent: z.boolean().optional().default(false),
});
