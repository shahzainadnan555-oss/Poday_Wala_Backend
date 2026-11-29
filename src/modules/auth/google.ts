/**
 * Google ID-token verification - OWNER: AUTH (docs/integrations/google-signin.md §3.3, normative).
 *
 * - One module-level OAuth2Client (keeps Google's certificate cache) with EXPLICIT issuers (the library's
 *   default list would also accept `googleapis.com`) and a 5 s timeout.
 * - Certificates are warmed separately so a network failure is a 502 PROVIDER_ERROR, not a "bad token".
 * - verifyIdToken always gets the non-empty audience list (without it ANY Google client's token passes).
 * - The library does not check `email_verified`: we require `email_verified === true`.
 * - The library's error messages contain the JWT / payload (email) - they are never logged or returned.
 */
import { OAuth2Client, type TokenPayload } from 'google-auth-library';

import { providerError, providerNotConfigured, unauthorized } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { googleAuthConfig } from './config';
import type { FederatedProfile } from './federated';

/** Accepted Google issuers. */
export const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'] as const;

let client: OAuth2Client | null = null;
function googleClient(): OAuth2Client {
  client ??= new OAuth2Client({ issuers: [...GOOGLE_ISSUERS], transporterOptions: { timeout: 5000 } });
  return client;
}

/** Short, PII-free reason for logs (never log the library's message itself). */
function rejectionReason(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (message.startsWith('Wrong recipient')) return 'WRONG_AUDIENCE';
  if (message.startsWith('Invalid issuer')) return 'WRONG_ISSUER';
  if (message.startsWith('Token used too late')) return 'EXPIRED';
  if (message.startsWith('Token used too early')) return 'NOT_YET_VALID';
  if (message.startsWith('Invalid token signature')) return 'BAD_SIGNATURE';
  if (message.startsWith('No pem found')) return 'UNKNOWN_KEY';
  if (message.startsWith('Expiration time too far')) return 'EXPIRY_TOO_FAR';
  return error instanceof SyntaxError ? 'MALFORMED' : 'INVALID';
}

function displayName(payload: { name?: string; given_name?: string; family_name?: string }): string | null {
  const raw = payload.name?.trim() || [payload.given_name, payload.family_name].filter(Boolean).join(' ').trim();
  const cleaned = raw.replace(/[\p{Cc}‪-‮⁦-⁩]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return cleaned.length >= 2 ? cleaned : null;
}

/** Verifies a Google ID token and returns the federated profile. Throws 503 / 502 / 401. */
export async function verifyGoogleIdToken(idToken: string): Promise<FederatedProfile> {
  const config = googleAuthConfig();
  if (!config) throw providerNotConfigured("Google sign-in isn't available right now.", { reason: 'GOOGLE_NOT_CONFIGURED' });
  const oauth = googleClient();

  try {
    await oauth.getFederatedSignonCertsAsync();
  } catch (error) {
    logger.warn({ errorName: error instanceof Error ? error.name : 'unknown' }, 'Google signing certificates unavailable');
    throw providerError("We couldn't reach Google. Please try again.", { reason: 'GOOGLE_CERTS_UNAVAILABLE' });
  }

  let payload: TokenPayload | undefined;
  try {
    const ticket = await oauth.verifyIdToken({ idToken, audience: config.audiences });
    payload = ticket.getPayload();
  } catch (error) {
    logger.info({ reason: rejectionReason(error) }, 'Google ID token rejected');
    throw unauthorized('Google sign-in failed. Please try again.', { reason: 'GOOGLE_TOKEN_INVALID' });
  }

  if (!payload || !(GOOGLE_ISSUERS as readonly string[]).includes(payload.iss) || typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 255) {
    logger.info({ reason: 'BAD_CLAIMS' }, 'Google ID token rejected');
    throw unauthorized('Google sign-in failed. Please try again.', { reason: 'GOOGLE_TOKEN_INVALID' });
  }
  if (typeof payload.email !== 'string' || !payload.email || payload.email_verified !== true) {
    throw unauthorized("Your Google account's email isn't verified. Verify it with Google, or continue with your mobile number.", {
      reason: 'GOOGLE_EMAIL_NOT_VERIFIED',
    });
  }
  const email = payload.email.trim().toLowerCase();
  return {
    provider: 'GOOGLE',
    subject: payload.sub,
    email,
    emailVerified: true,
    // Google is authoritative for Gmail addresses and for Workspace accounts (`hd`) - docs §3.5.
    authoritative: email.endsWith('@gmail.com') || Boolean(payload.hd),
    name: displayName(payload),
  };
}
