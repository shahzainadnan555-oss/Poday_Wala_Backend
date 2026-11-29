/**
 * Sign in with Apple - identity-token verification - OWNER: AUTH.
 *
 * Why: App Store guideline 4.8 requires an equivalent privacy-preserving login when Google sign-in is
 * offered on iOS (docs/integrations/google-signin.md §7.6). The app uses expo-apple-authentication (iOS
 * only) and sends the `identityToken` here.
 *
 * Verification (Apple "Verifying a user"): signature against Apple's JWKS (https://appleid.apple.com/auth/keys,
 * cached by jose, refetched on unknown `kid`), `iss` = https://appleid.apple.com, `aud` = APPLE_BUNDLE_ID,
 * `exp` (60 s tolerance), and the nonce when the app used one: the token's `nonce` claim must equal
 * SHA-256(hex) of the raw nonce the app sends us. Apple's page says "JWS E256" but the published keys are
 * RSA keys with alg RS256 (checked 2026-11-21) - we follow the published keys and accept RS256 only.
 *
 * Claims: `sub` = AuthIdentity.providerUserId; `email` may be a private-relay address and may be missing;
 * `email_verified` / `is_private_email` may be booleans or the strings "true"/"false".
 */
import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTPayload } from 'jose';

import { sha256, timingSafeEqualStr } from '../../lib/crypto';
import { providerError, providerNotConfigured, unauthorized } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { appleAuthConfig } from './config';
import type { FederatedProfile } from './federated';

/** Apple's identity-token issuer. */
export const APPLE_ISSUER = 'https://appleid.apple.com';
/** Apple's public signing keys. */
export const APPLE_KEYS_URL = 'https://appleid.apple.com/auth/keys';
/** Apple private email relay domain. */
export const APPLE_RELAY_DOMAIN = 'privaterelay.appleid.com';

type KeySet = ReturnType<typeof createRemoteJWKSet>;
let keySet: KeySet | null = null;

function appleKeys(): KeySet {
  keySet ??= createRemoteJWKSet(new URL(APPLE_KEYS_URL), { timeoutDuration: 5000, cooldownDuration: 30_000, cacheMaxAge: 6 * 60 * 60 * 1000 });
  return keySet;
}

/** Drops the cached key set (tests). */
export function resetAppleKeyCache(): void {
  keySet = null;
}

const INVALID_MESSAGE = 'Sign in with Apple failed. Please try again.';

function isTrue(value: unknown): boolean {
  return value === true || value === 'true';
}

/**
 * True when the error comes from fetching Apple's keys (network, timeout, bad response) rather than from
 * the token. Token problems are specific JOSE errors (JWTExpired, JWTClaimValidationFailed, JWSInvalid,
 * JWSSignatureVerificationFailed, JWKSNoMatchingKey, ...); fetch failures are timeouts, generic JOSE
 * errors ("Expected 200 OK") or plain network errors.
 */
function isKeyFetchError(error: unknown): boolean {
  if (error instanceof joseErrors.JWKSTimeout || error instanceof joseErrors.JWKSInvalid) return true;
  if (error instanceof joseErrors.JOSEError) return error.constructor === joseErrors.JOSEError;
  return true;
}

function keysUnavailable(): Error {
  return providerError("We couldn't reach Apple. Please try again.", { reason: 'APPLE_KEYS_UNAVAILABLE' });
}

/** Input of {@link verifyAppleIdentityToken}. */
export interface AppleSignInInput {
  identityToken: string;
  nonce?: string;
  fullName?: { givenName?: string | null; familyName?: string | null } | null;
}

/** Verifies an Apple identity token and returns the federated profile. Throws 503 / 502 / 401. */
export async function verifyAppleIdentityToken(input: AppleSignInInput): Promise<FederatedProfile> {
  const config = appleAuthConfig();
  if (!config) throw providerNotConfigured("Sign in with Apple isn't available right now.", { reason: 'APPLE_NOT_CONFIGURED' });
  const keys = appleKeys();
  if (!keys.fresh) {
    try {
      await keys.reload();
    } catch (error) {
      logger.warn({ errorName: error instanceof Error ? error.name : 'unknown' }, 'Apple signing keys unavailable');
      throw keysUnavailable();
    }
  }

  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(input.identityToken, keys, {
      issuer: APPLE_ISSUER,
      audience: config.audiences,
      algorithms: ['RS256'],
      clockTolerance: 60,
      requiredClaims: ['sub', 'iat', 'exp'],
    }));
  } catch (error) {
    if (isKeyFetchError(error)) {
      // e.g. an unknown `kid` triggered a refetch that failed - not the user's fault.
      logger.warn({ errorName: error instanceof Error ? error.name : 'unknown' }, 'Apple signing keys unavailable');
      throw keysUnavailable();
    }
    logger.info({ reason: (error as joseErrors.JOSEError).code }, 'Apple identity token rejected');
    throw unauthorized(INVALID_MESSAGE, { reason: 'APPLE_TOKEN_INVALID' });
  }

  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 255) {
    throw unauthorized(INVALID_MESSAGE, { reason: 'APPLE_TOKEN_INVALID' });
  }
  const claimNonce = typeof payload.nonce === 'string' ? payload.nonce : null;
  if (input.nonce) {
    if (!claimNonce || !timingSafeEqualStr(claimNonce.toLowerCase(), sha256(input.nonce))) {
      throw unauthorized(INVALID_MESSAGE, { reason: 'APPLE_NONCE_MISMATCH' });
    }
  } else if (claimNonce) {
    // The app bound this token to a nonce; without it we cannot check the binding.
    throw unauthorized(INVALID_MESSAGE, { reason: 'APPLE_NONCE_REQUIRED' });
  }

  const email = typeof payload.email === 'string' && payload.email.includes('@') ? payload.email.trim().toLowerCase() : null;
  const emailVerified = Boolean(email) && isTrue(payload.email_verified);
  const isPrivateRelay = Boolean(email) && (isTrue(payload.is_private_email) || Boolean(email?.endsWith(`@${APPLE_RELAY_DOMAIN}`)));
  const appleDomain = Boolean(email && /@(icloud|me|mac)\.com$/.test(email));
  const given = input.fullName?.givenName?.trim() ?? '';
  const family = input.fullName?.familyName?.trim() ?? '';
  const name = `${given} ${family}`.replace(/[\p{Cc}‪-‮⁦-⁩]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 80);

  return {
    provider: 'APPLE',
    subject: payload.sub,
    email,
    emailVerified,
    // Apple controls relay addresses and its own domains; for other addresses it is not authoritative.
    authoritative: emailVerified && (isPrivateRelay || appleDomain),
    name: name.length >= 2 ? name : null,
  };
}
