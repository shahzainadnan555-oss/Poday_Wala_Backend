/**
 * Meta routes - OWNER: FOUNDATION. Prefix /api/v1/meta.
 *
 *   GET /api/v1/meta/config → { country: "PK", currency: "PKR", timezone, cities (active + coming soon, with
 *       areas), paymentMethods [{ method, enabled, label, reason? }], features, googleClientIds, support }
 */
import type { FastifyPluginAsync } from 'fastify';

import { getAppConfig } from './service';

const metaRoutes: FastifyPluginAsync = async (app) => {
  app.get('/config', async (_req, reply) => {
    void reply.header('cache-control', 'public, max-age=60');
    return getAppConfig();
  });
};

export default metaRoutes;
