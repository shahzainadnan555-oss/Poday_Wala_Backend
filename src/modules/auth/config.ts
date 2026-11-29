/**
 * Federated sign-in configuration (Google, Apple) - OWNER: AUTH.
 *
 *   GOOGLE_WEB_CLIENT_ID      required to enable Google sign-in; the `aud` of Android, iOS and web tokens
 *   GOOGLE_IOS_CLIENT_ID      optional extra accepted audience (iOS builds without serverClientID)
 *   GOOGLE_ANDROID_CLIENT_ID  optional extra accepted audience (never the `aud` with Credential Manager)
 *   APPLE_BUNDLE_ID           iOS bundle id = `aud` of Sign in with Apple identity tokens
 *                             (default pk.podaywala.app outside production; required in production)
 *
 * All values are PUBLIC identifiers (no client secrets exist in this design - docs/integrations/google-signin.md §8).
 * Read lazily on every call so tests can set process.env at runtime.
 */
import { env, readEnvSource } from '../../config/env';
import { logger } from '../../lib/logger';

const GOOGLE_CLIENT_ID = /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/;
const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/** Default iOS bundle id (app.json `ios.bundleIdentifier`). */
export const DEFAULT_APPLE_BUNDLE_ID = 'pk.podaywala.app';

/** Google sign-in configuration (null = not configured → 503 PROVIDER_NOT_CONFIGURED). */
export interface GoogleAuthConfig {
  webClientId: string;
  iosClientId: string | null;
  androidClientId: string | null;
  /** Accepted `aud` values (non-empty). */
  audiences: string[];
}

/** Apple sign-in configuration. */
export interface AppleAuthConfig {
  bundleId: string;
  audiences: string[];
}

const warned = new Set<string>();
function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  logger.warn({ variable: key }, message);
}

function clientId(source: Record<string, string>, key: string): string | null {
  const value = source[key];
  if (!value) return null;
  if (!GOOGLE_CLIENT_ID.test(value)) {
    warnOnce(key, `${key} does not look like a Google OAuth client id (<digits>-<id>.apps.googleusercontent.com); ignored`);
    return null;
  }
  return value;
}

/** Google configuration, or null when GOOGLE_WEB_CLIENT_ID is not (validly) set. */
export function googleAuthConfig(): GoogleAuthConfig | null {
  const source = readEnvSource();
  const webClientId = clientId(source, 'GOOGLE_WEB_CLIENT_ID');
  if (!webClientId) return null;
  const iosClientId = clientId(source, 'GOOGLE_IOS_CLIENT_ID');
  const androidClientId = clientId(source, 'GOOGLE_ANDROID_CLIENT_ID');
  return {
    webClientId,
    iosClientId,
    androidClientId,
    audiences: [...new Set([webClientId, iosClientId, androidClientId].filter((v): v is string => Boolean(v)))],
  };
}

/** Apple configuration, or null when APPLE_BUNDLE_ID is unset in production (or invalid). */
export function appleAuthConfig(): AppleAuthConfig | null {
  const source = readEnvSource();
  const configured = source.APPLE_BUNDLE_ID;
  if (configured && !BUNDLE_ID.test(configured)) {
    warnOnce('APPLE_BUNDLE_ID', 'APPLE_BUNDLE_ID is not a valid bundle identifier; Sign in with Apple is disabled');
    return null;
  }
  const bundleId = configured ?? (env.isProduction ? null : DEFAULT_APPLE_BUNDLE_ID);
  if (!bundleId) return null;
  return { bundleId, audiences: [bundleId] };
}
