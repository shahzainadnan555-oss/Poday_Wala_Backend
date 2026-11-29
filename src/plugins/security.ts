/**
 * Security headers (@fastify/helmet) for every route.
 *
 * - Cross-Origin-Resource-Policy is "cross-origin" so the Expo web app (another origin) can load media
 *   images and API responses.
 * - CSP nonces are enabled for the few HTML pages (payment launch/return pages): use `reply.cspNonce.script`
 *   on inline <script> tags. Routes that post forms to a provider must extend `form-action` via route
 *   options, e.g. `{ helmet: { contentSecurityPolicy: { directives: { formAction: ["'self'", 'https://provider'] } } } }`.
 */
import helmet from '@fastify/helmet';
import fp from 'fastify-plugin';

export default fp(
  async function securityPlugin(app) {
    await app.register(helmet, {
      global: true,
      enableCSPNonces: true,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      crossOriginEmbedderPolicy: false,
    });
  },
  { name: 'poday-wala-security' },
);
