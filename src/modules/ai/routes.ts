/**
 * AI Garden Designer routes - OWNER: AI. Prefix /api/v1/ai. Full contract: docs/api/ai.md.
 *
 *   GET    /config                              public: service status (LIVE / TEST_MODE / UNAVAILABLE), labels, limits, consent text, option lists
 *   GET    /packages                            CUSTOMER: active packages + wallet + service status
 *   POST   /packages/:id/purchase               CUSTOMER: free intro granted at once (verified phone) | paid → { payment: { purpose: AI_PACKAGE, referenceId } }
 *   GET    /purchases/:id                       CUSTOMER (owner): purchase status + wallet
 *   GET    /wallet                              CUSTOMER: credits + today's usage
 *   GET    /wallet/transactions                 CUSTOMER: credit history (paginated)
 *   POST   /sessions                            CUSTOMER: photo + consent + city + brief → ANALYZING (background analysis)
 *   GET    /sessions                            CUSTOMER: my design sessions (paginated)
 *   GET    /sessions/:id                        CUSTOMER (owner): session, analysis, generations (signed URLs), wallet, actions
 *   POST   /sessions/:id/retry                  CUSTOMER (owner): retry a failed analysis (temporary failures)
 *   DELETE /sessions/:id                        CUSTOMER (owner): delete the session and its images (privacy)
 *   POST   /sessions/:id/generations            CUSTOMER (owner): INITIAL | VARIATION (1 generation credit)
 *   GET    /generations/:id                     CUSTOMER (owner): one generation (poll while QUEUED/PROCESSING)
 *   POST   /generations/:id/edit                CUSTOMER (owner): instruction → EDIT generation (1 edit credit)
 *   POST   /generations/:id/save                CUSTOMER (owner): save / unsave a finished design
 *   GET    /designs                             CUSTOMER: saved designs (paginated)
 *   POST   /generations/:id/convert-to-project  CUSTOMER (owner): DRAFT project → { projectId, route }
 *
 * The AI_PACKAGE payment handler and the recovery job live in ./register.ts.
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';

import { env } from '../../config/env';
import { authUser, requireRoles } from '../../lib/auth/guards';
import { logger } from '../../lib/logger';
import { parseBody, parseParams, parseQuery } from '../../lib/http';
import { idempotencyKeyFrom, withIdempotency } from '../payments/idempotency';
import { recoverStaleAiWork, STALE_AFTER_MS } from './pipeline';
import { createGenerationSchema, createSessionSchema, editGenerationSchema, idParams, listSessionsQuerySchema, pageOnlyQuerySchema, saveGenerationSchema } from './schemas';
import {
  convertGenerationToProject,
  createGeneration,
  createSession,
  deleteSession,
  editGeneration,
  getConfigView,
  getGenerationView,
  getPurchase,
  getSessionView,
  getWalletView,
  listCreditTransactions,
  listPackages,
  listSavedDesigns,
  listSessions,
  purchasePackage,
  retrySessionAnalysis,
  saveGeneration,
} from './service';

const customer = requireRoles('CUSTOMER');

/** Runs `work` once per Idempotency-Key (optional header) and replies with its status code. */
async function idempotent<T>(req: FastifyRequest, reply: FastifyReply, scope: string, request: unknown, work: () => Promise<{ statusCode: number; body: T }>): Promise<T> {
  const me = authUser(req);
  const result = await withIdempotency({ key: idempotencyKeyFrom(req), userId: me.id, scope, request }, work);
  if (result.replayed) void reply.header('idempotent-replayed', 'true');
  void reply.status(result.statusCode);
  return result.body;
}

const aiRoutes: FastifyPluginAsync = async (app) => {
  // Boot recovery (never in tests): fail + refund work left PROCESSING by a dead process, re-queue unclaimed
  // work, and repeat once after the stale window so a fresh restart is covered too. The periodic job
  // `ai.recoverStale` (./register.ts) keeps doing this while jobs are enabled.
  app.addHook('onReady', async () => {
    if (env.isTest) return;
    const run = () => recoverStaleAiWork().catch((error: unknown) => logger.error({ err: error }, 'AI recovery failed'));
    setTimeout(() => void run(), 2_000).unref();
    setTimeout(() => void run(), STALE_AFTER_MS + 15_000).unref();
  });

  app.get('/config', async () => getConfigView());

  // Packages, wallet, purchases ---------------------------------------------------------------------

  app.get('/packages', { preHandler: customer }, async (req) => listPackages(authUser(req).id));

  app.post('/packages/:id/purchase', { preHandler: customer, config: { rateLimit: { max: 30, timeWindow: '1 hour' } } }, async (req, reply) => {
    const { id } = parseParams(idParams, req);
    const me = authUser(req);
    return idempotent(req, reply, 'ai.packages.purchase', { id }, async () => {
      const result = await purchasePackage(me, id);
      return { statusCode: 201, body: result };
    });
  });

  app.get('/purchases/:id', { preHandler: customer }, async (req) => {
    const { id } = parseParams(idParams, req);
    return getPurchase(authUser(req).id, id);
  });

  app.get('/wallet', { preHandler: customer }, async (req) => getWalletView(authUser(req).id));

  app.get('/wallet/transactions', { preHandler: customer }, async (req) => {
    const query = parseQuery(pageOnlyQuerySchema, req);
    return listCreditTransactions(authUser(req).id, query);
  });

  // Sessions -----------------------------------------------------------------------------------------

  app.post('/sessions', { preHandler: customer, config: { rateLimit: { max: 30, timeWindow: '1 hour' } } }, async (req, reply) => {
    const body = parseBody(createSessionSchema, req);
    const me = authUser(req);
    const stored = await idempotent(req, reply, 'ai.sessions.create', body, async () => {
      const session = await createSession(me, body);
      return { statusCode: 201, body: { sessionId: session.id } };
    });
    return getSessionView(me.id, stored.sessionId);
  });

  app.get('/sessions', { preHandler: customer }, async (req) => {
    const query = parseQuery(listSessionsQuerySchema, req);
    return listSessions(authUser(req).id, query);
  });

  app.get('/sessions/:id', { preHandler: customer }, async (req) => {
    const { id } = parseParams(idParams, req);
    return getSessionView(authUser(req).id, id);
  });

  app.post('/sessions/:id/retry', { preHandler: customer, config: { rateLimit: { max: 20, timeWindow: '1 hour' } } }, async (req) => {
    const { id } = parseParams(idParams, req);
    return retrySessionAnalysis(authUser(req).id, id);
  });

  app.delete('/sessions/:id', { preHandler: customer, config: { rateLimit: { max: 60, timeWindow: '1 hour' } } }, async (req) => {
    const { id } = parseParams(idParams, req);
    return deleteSession(authUser(req).id, id);
  });

  // Generations --------------------------------------------------------------------------------------

  app.post('/sessions/:id/generations', { preHandler: customer, config: { rateLimit: { max: 60, timeWindow: '1 hour' } } }, async (req, reply) => {
    const { id } = parseParams(idParams, req);
    const body = parseBody(createGenerationSchema, req);
    const me = authUser(req);
    const stored = await idempotent(req, reply, 'ai.generations.create', { id, ...body }, async () => {
      const result = await createGeneration(me.id, id, body);
      return { statusCode: 201, body: { generationId: result.generation.id } };
    });
    const generation = await getGenerationView(me.id, stored.generationId);
    return { generation, wallet: await getWalletView(me.id) };
  });

  app.get('/generations/:id', { preHandler: customer }, async (req) => {
    const { id } = parseParams(idParams, req);
    return getGenerationView(authUser(req).id, id);
  });

  app.post('/generations/:id/edit', { preHandler: customer, config: { rateLimit: { max: 60, timeWindow: '1 hour' } } }, async (req, reply) => {
    const { id } = parseParams(idParams, req);
    const { instruction } = parseBody(editGenerationSchema, req);
    const me = authUser(req);
    const stored = await idempotent(req, reply, 'ai.generations.edit', { id, instruction }, async () => {
      const result = await editGeneration(me.id, id, instruction);
      return { statusCode: 201, body: { generationId: result.generation.id } };
    });
    const generation = await getGenerationView(me.id, stored.generationId);
    return { generation, wallet: await getWalletView(me.id) };
  });

  app.post('/generations/:id/save', { preHandler: customer }, async (req) => {
    const { id } = parseParams(idParams, req);
    const { saved } = parseBody(saveGenerationSchema, req);
    return saveGeneration(authUser(req).id, id, saved);
  });

  app.get('/designs', { preHandler: customer }, async (req) => {
    const query = parseQuery(pageOnlyQuerySchema, req);
    return listSavedDesigns(authUser(req).id, query);
  });

  app.post('/generations/:id/convert-to-project', { preHandler: customer, config: { rateLimit: { max: 30, timeWindow: '1 hour' } } }, async (req, reply) => {
    const { id } = parseParams(idParams, req);
    const me = authUser(req);
    return idempotent(req, reply, 'ai.generations.convert', { id }, async () => {
      const result = await convertGenerationToProject(me.id, id);
      return { statusCode: result.created ? 201 : 200, body: result };
    });
  });
};

export default aiRoutes;
