/**
 * Per-user route rate limits for the ENGAGEMENT modules (notifications, devices, addresses, estimator).
 * Applied after authentication (mobile carriers put many users behind one IP); anonymous requests fall
 * back to the client IP.
 */
import type { FastifyContextConfig, FastifyRequest } from 'fastify';

export function perUserLimit(max: number, timeWindow: string): FastifyContextConfig {
  return {
    rateLimit: {
      max,
      timeWindow,
      hook: 'preHandler',
      keyGenerator: (req: FastifyRequest) => (req.user ? `user:${req.user.id}` : `ip:${req.ip}`),
    },
  };
}
