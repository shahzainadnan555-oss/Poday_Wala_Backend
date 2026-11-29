/**
 * App helper for HTTP tests with `app.inject()`.
 *
 *   let app: FastifyInstance;
 *   beforeAll(async () => { app = await buildTestApp(); });
 *   afterAll(async () => { await app.close(); });
 *
 * To add test-only routes, pass `extend` (runs before the app is ready):
 *   app = await buildTestApp((app) => { app.get('/__test', { preHandler: requireAuth }, async () => ({ ok: true })); });
 */
import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/app';

/** Builds the full app (all plugins and module routes), optionally adds routes, and waits until ready. */
export async function buildTestApp(extend?: (app: FastifyInstance) => void | Promise<void>): Promise<FastifyInstance> {
  const app = await buildApp();
  if (extend) await extend(app);
  await app.ready();
  return app;
}
