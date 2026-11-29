/**
 * Account-security policy helpers - OWNER: AUTH.
 *
 * "Verified sign-in methods" are the ways a person can prove they own an account:
 *   PHONE  - verified mobile number (SMS OTP)
 *   EMAIL  - verified email address (password, or a reset code sent to it)
 *   GOOGLE / APPLE - linked identities (verified ID tokens)
 *
 * Email ownership (pre-hijacking protection, ARCHITECTURE.md §6 + decision recorded in docs/api/auth.md):
 * an UNVERIFIED email on an account is only a claim. When someone later proves they control that email
 * (Google/Apple token for which the provider is authoritative, or a reset code):
 *   - the account has no other verified method  → the prover takes the account over: the email becomes
 *     verified, the old password is invalidated (federated) / replaced (reset) and every session revoked;
 *   - the account HAS another verified method (e.g. a verified phone) → the email proof must NOT grant
 *     access (the account may belong to someone who typed the wrong email, or carry an attacker's
 *     "trojan" phone): the prover is asked to sign in with the account's existing method instead.
 */
import type { AuthProvider, Prisma } from '../../lib/db';
import { conflict, forbidden, unauthorized, type AppError } from '../../lib/errors';

/** User fields needed to evaluate sign-in methods. */
export const factorUserSelect = {
  email: true,
  emailVerifiedAt: true,
  phone: true,
  phoneVerifiedAt: true,
  identities: { select: { provider: true, verifiedAt: true } },
} satisfies Prisma.UserSelect;

/** A user loaded with {@link factorUserSelect}. */
export interface FactorUser {
  email: string | null;
  emailVerifiedAt: Date | null;
  phone: string | null;
  phoneVerifiedAt: Date | null;
  identities: Array<{ provider: AuthProvider; verifiedAt: Date | null }>;
}

/** The account's verified sign-in methods. */
export function verifiedSignInMethods(user: FactorUser): Set<AuthProvider> {
  const methods = new Set<AuthProvider>();
  if (user.phone && user.phoneVerifiedAt) methods.add('PHONE');
  if (user.email && user.emailVerifiedAt) methods.add('EMAIL');
  for (const identity of user.identities) {
    if ((identity.provider === 'GOOGLE' || identity.provider === 'APPLE') && identity.verifiedAt) methods.add(identity.provider);
  }
  return methods;
}

/** How strongly an account owns its email address. */
export type EmailOwnership = 'VERIFIED' | 'UNVERIFIED_SOLE' | 'UNVERIFIED_PROTECTED';

/**
 * VERIFIED: the account proved the email. UNVERIFIED_SOLE: unproven and the account has no other verified
 * method (classic pre-hijack case). UNVERIFIED_PROTECTED: unproven but the account has another verified method.
 */
export function emailOwnership(user: FactorUser): EmailOwnership {
  if (user.emailVerifiedAt) return 'VERIFIED';
  const methods = verifiedSignInMethods(user);
  methods.delete('EMAIL');
  return methods.size > 0 ? 'UNVERIFIED_PROTECTED' : 'UNVERIFIED_SOLE';
}

/** Human label of a sign-in method. */
export function methodLabel(provider: AuthProvider): string {
  switch (provider) {
    case 'PHONE':
      return 'Mobile number';
    case 'EMAIL':
      return 'Email and password';
    case 'GOOGLE':
      return 'Google';
    case 'APPLE':
      return 'Apple';
    default:
      return provider;
  }
}

/** The error for a suspended account (only shown after the person proved who they are). */
export function accountSuspendedError(): AppError {
  return forbidden('Your account is suspended. Please contact Poday Wala support.', { reason: 'ACCOUNT_SUSPENDED' });
}

/** Throws unless the account may sign in (ACTIVE). */
export function assertCanSignIn(user: { status: string }): void {
  if (user.status === 'SUSPENDED') throw accountSuspendedError();
  if (user.status !== 'ACTIVE') throw unauthorized('This account no longer exists.', { reason: 'ACCOUNT_DELETED' });
}

/** 409 for an existing account whose (unverified) email must not be taken over by a sign-in proof. */
export function signInWithExistingMethodError(providerLabel: string): AppError {
  return conflict(
    `An account with this email already exists. Sign in the way you did before (for example with your mobile number), then connect ${providerLabel} in Account → Security.`,
    { reason: 'ACCOUNT_EXISTS_SIGN_IN_REQUIRED' },
  );
}
