/**
 * AUTH slice test helpers (tests/auth, tests/users, tests/messaging).
 *
 * - buildAuthTestApp(): the full app (tests/helpers buildTestApp) - or, while another slice's
 *   in-progress module cannot be imported, the same core plugins with only the AUTH routes
 *   (auth, messaging webhooks, users). A warning is printed when the fallback is used.
 * - Dev outbox readers for SMS/email codes (console providers), unique client IPs (route rate limits are
 *   per IP), Google/Apple token signers with locally generated RSA keys.
 */
import { randomInt } from 'node:crypto';

import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { OAuth2Client } from 'google-auth-library';
import { exportJWK, exportSPKI, generateKeyPair, SignJWT, type JWK, type JWTPayload } from 'jose';
import { vi } from 'vitest';

import { registerAuthDecorators } from '../../src/lib/auth/guards';
import { logger } from '../../src/lib/logger';
import { flushBackgroundTasks } from '../../src/modules/messaging/background';
import { clearDevOutbox, lastDevMessageTo } from '../../src/modules/messaging/outbox';
import bodyParsersPlugin from '../../src/plugins/body-parsers';
import corsPlugin from '../../src/plugins/cors';
import errorHandlerPlugin from '../../src/plugins/error-handler';
import rateLimitPlugin from '../../src/plugins/rate-limit';
import securityPlugin from '../../src/plugins/security';

export { clearDevOutbox, flushBackgroundTasks };

async function buildIsolatedApp(): Promise<FastifyInstance> {
  const [{ default: authRoutes }, { default: messagingRoutes }, { default: usersRoutes }] = await Promise.all([
    import('../../src/modules/auth/routes'),
    import('../../src/modules/messaging/routes'),
    import('../../src/modules/users/routes'),
  ]);
  const app = Fastify({ loggerInstance: logger as FastifyBaseLogger, routerOptions: { ignoreTrailingSlash: true }, bodyLimit: 1024 * 1024 });
  registerAuthDecorators(app);
  await app.register(securityPlugin);
  await app.register(corsPlugin);
  await app.register(rateLimitPlugin);
  await app.register(errorHandlerPlugin);
  await app.register(bodyParsersPlugin);
  await app.register(authRoutes, { prefix: '/api/v1/auth' });
  await app.register(messagingRoutes, { prefix: '/api/v1/auth/sms/status' });
  await app.register(usersRoutes, { prefix: '/api/v1/me' });
  await app.ready();
  return app;
}

/** The app under test (full app when it can be built, otherwise only the AUTH routes). */
export async function buildAuthTestApp(): Promise<FastifyInstance> {
  try {
    const { buildTestApp } = await import('../helpers/app');
    return await buildTestApp();
  } catch (error) {
    console.warn(`[auth tests] full app could not be built (${(error as Error).message.split('\n')[0]}); using AUTH routes only`);
    return buildIsolatedApp();
  }
}

/** A unique client IP per call (route-level rate limits are per IP). */
export function uniqueIp(): string {
  return `10.${randomInt(1, 255)}.${randomInt(0, 255)}.${randomInt(1, 255)}`;
}

/** The 6-digit code in the last SMS sent to `phone` (console provider). */
export function lastSmsCode(phone: string): string {
  const message = lastDevMessageTo('sms', phone);
  const code = message ? /\b(\d{6})\b/.exec(message.body)?.[1] : undefined;
  if (!code) throw new Error(`No SMS code captured for ${phone}`);
  return code;
}

/** The 6-digit code in the last email sent to `email` (console provider). */
export function lastEmailCode(email: string): string {
  const message = lastDevMessageTo('email', email);
  const code = message ? /Your code: (\d{6})/.exec(message.body)?.[1] : undefined;
  if (!code) throw new Error(`No email code captured for ${email}`);
  return code;
}

/** A different 6-digit code than `code`. */
export function wrongCode(code: string): string {
  return code === '000000' ? '111111' : '000000';
}

// ---------------------------------------------------------------------------------------------------
// Google
// ---------------------------------------------------------------------------------------------------

export const GOOGLE_WEB_CLIENT_ID = '123456789012-testwebclient0000000000000000000.apps.googleusercontent.com';
export const GOOGLE_IOS_CLIENT_ID = '123456789012-testiosclient0000000000000000000.apps.googleusercontent.com';

/** Signs Google-style ID tokens with a local RSA key; `stub()` makes google-auth-library use it. */
export async function createGoogleSigner() {
  const kid = 'test-google-kid';
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const pem = await exportSPKI(publicKey);
  return {
    async sign(claims: Partial<JWTPayload> & Record<string, unknown>, options: { kid?: string; key?: CryptoKey } = {}): Promise<string> {
      const now = Math.floor(Date.now() / 1000);
      const payload = {
        iss: 'https://accounts.google.com',
        aud: GOOGLE_WEB_CLIENT_ID,
        azp: GOOGLE_IOS_CLIENT_ID,
        sub: '100000000000000000001',
        email: 'ali.test@gmail.com',
        email_verified: true,
        name: 'Ali Test',
        iat: now,
        exp: now + 3600,
        ...claims,
      };
      return new SignJWT(payload).setProtectedHeader({ alg: 'RS256', kid: options.kid ?? kid, typ: 'JWT' }).sign(options.key ?? privateKey);
    },
    /** Stubs Google's certificate download with this key (restore with vi.restoreAllMocks()). */
    stub() {
      return vi.spyOn(OAuth2Client.prototype, 'getFederatedSignonCertsAsync').mockResolvedValue({ certs: { [kid]: pem }, format: 'PEM' } as never);
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// Apple
// ---------------------------------------------------------------------------------------------------

export const APPLE_BUNDLE_ID = 'pk.podaywala.app';

/** Signs Apple-style identity tokens; `stubFetch()` serves the JWKS at https://appleid.apple.com/auth/keys. */
export async function createAppleSigner() {
  const kid = 'test-apple-kid';
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };
  return {
    jwks: { keys: [jwk] },
    async sign(claims: Partial<JWTPayload> & Record<string, unknown>, options: { kid?: string } = {}): Promise<string> {
      const now = Math.floor(Date.now() / 1000);
      const payload = {
        iss: 'https://appleid.apple.com',
        aud: APPLE_BUNDLE_ID,
        sub: '001234.abcdef0123456789abcdef0123456789.1234',
        email: 'xyz123@privaterelay.appleid.com',
        email_verified: 'true',
        is_private_email: 'true',
        iat: now,
        exp: now + 600,
        ...claims,
      };
      return new SignJWT(payload).setProtectedHeader({ alg: 'RS256', kid: options.kid ?? kid }).sign(privateKey);
    },
    stubFetch(options: { fail?: boolean } = {}) {
      const keys = { keys: [jwk] };
      return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://appleid.apple.com/auth/keys') {
          if (options.fail) throw new TypeError('fetch failed');
          return new Response(JSON.stringify(keys), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('not found', { status: 404 });
      });
    },
  };
}

/** Runs `fn` with extra/overridden environment variables (undefined deletes), then restores them. */
export async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const previous = new Map(Object.keys(vars).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
