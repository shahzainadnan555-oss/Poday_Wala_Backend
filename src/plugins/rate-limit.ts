/**
 * Rate limiting (@fastify/rate-limit, in-memory store per process).
 *
 * - Global: RATE_LIMIT_GLOBAL_MAX (default 300) requests per minute per IP on every route.
 * - Stricter per-route limits (auth, OTP, uploads) via route config:
 *     app.post('/otp/request', { config: { rateLimit: { max: 5, timeWindow: '10 minutes' } } }, handler)
 * - Disable for a route with `config: { rateLimit: false }` (used for media file serving and /health).
 * - Exceeding a limit returns 429 RATE_LIMITED with `details.retryAfterSeconds` and a Retry-After header.
 *
 * Behind a reverse proxy set TRUST_PROXY so `req.ip` is the real client IP. With several API instances
 * the limits are per instance (a shared store such as Redis can be plugged in later).
 */
import rateLimit from '@fastify/rate-limit';
import fp from 'fastify-plugin';

import { env } from '../config/env';
import { rateLimited } from '../lib/errors';

export default fp(
  async function rateLimitPlugin(app) {
    await app.register(rateLimit, {
      global: true,
      max: env.RATE_LIMIT_GLOBAL_MAX,
      timeWindow: '1 minute',
      errorResponseBuilder: (_req, context) =>
        rateLimited('Too many requests. Please wait a moment and try again.', Math.ceil(context.ttl / 1000)),
    });
  },
  { name: 'poday-wala-rate-limit' },
);
