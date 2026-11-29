/**
 * CORS for browser clients (the Expo web build used for QA, the admin panel on the web).
 * Native apps do not send an Origin header and are unaffected. Credentials (cookies) are not used:
 * authentication is a Bearer token.
 *
 * Allowed origins: CORS_ORIGINS + the origin of APP_WEB_URL, plus Expo web dev origins outside production.
 */
import cors from '@fastify/cors';
import fp from 'fastify-plugin';

import { env } from '../config/env';

/** Expo web / Metro dev-server origins allowed outside production. */
export const DEV_WEB_ORIGINS = [
  'http://localhost:8081',
  'http://127.0.0.1:8081',
  'http://localhost:8082',
  'http://localhost:19006',
  'http://127.0.0.1:19006',
];

/** The exact list of allowed browser origins. */
export function allowedOrigins(): string[] {
  const origins = new Set<string>(env.CORS_ORIGINS);
  try {
    origins.add(new URL(env.APP_WEB_URL).origin);
  } catch {
    /* APP_WEB_URL is validated by env.ts */
  }
  if (!env.isProduction) for (const origin of DEV_WEB_ORIGINS) origins.add(origin);
  return [...origins];
}

export default fp(
  async function corsPlugin(app) {
    await app.register(cors, {
      origin: allowedOrigins(),
      methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Authorization', 'Content-Type', 'Accept', 'Accept-Language', 'Idempotency-Key', 'X-Request-Id', 'X-Device-Name', 'X-Client-Platform'],
      exposedHeaders: ['Retry-After', 'X-Request-Id', 'X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset'],
      credentials: false,
      maxAge: 600,
      logLevel: 'silent',
    });
  },
  { name: 'poday-wala-cors' },
);
