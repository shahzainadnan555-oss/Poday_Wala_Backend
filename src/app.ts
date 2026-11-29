/**
 * Fastify application factory. `buildApp()` registers the core plugins and every module's routes.
 * Used by src/server.ts (listen) and by tests (`app.inject()`); it never starts background jobs.
 *
 * SINGLE-VENDOR (docs/SINGLE_VENDOR_PLAN.md §3.1): this file is FROZEN after Phase 0 - only the lead edits
 * it. The seller self-service APIs (/api/v1/pro/*, /api/v1/supplier/*, /api/v1/subscriptions) are no longer
 * registered; their module files still exist until WS1/WS2 delete them. Payment purpose handlers are wired
 * through the side-effect imports of each module's register.ts below.
 */
import { randomUUID } from 'node:crypto';

import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyPluginAsync } from 'fastify';

import { env } from './config/env';
import { registerAuthDecorators } from './lib/auth/guards';
import { logger } from './lib/logger';
import bodyParsersPlugin from './plugins/body-parsers';
import corsPlugin from './plugins/cors';
import errorHandlerPlugin from './plugins/error-handler';
import rateLimitPlugin from './plugins/rate-limit';
import securityPlugin from './plugins/security';

// Payment purpose handlers (side effects: registerPaymentPurpose(...)) - see src/modules/payments/registry.ts
import './modules/orders/register';
import './modules/projects/register';
import './modules/ai/register';
import './modules/payments/register';

// Core (FOUNDATION)
import healthRoutes from './modules/health/routes';
import mediaRoutes, { mediaFileRoutes } from './modules/media/routes';
import metaRoutes from './modules/meta/routes';
// AUTH
import authRoutes from './modules/auth/routes';
import messagingRoutes from './modules/messaging/routes';
import usersRoutes from './modules/users/routes';
// CATALOG
import catalogRoutes, { homeRoutes, searchRoutes } from './modules/catalog/routes';
import locationsRoutes from './modules/locations/routes';
import reviewsRoutes from './modules/reviews/routes';
// COMMERCE
import cartRoutes from './modules/cart/routes';
import ordersRoutes from './modules/orders/routes';
import { productRoutes } from './modules/suppliers/public-products';
// PROJECTS
import projectsRoutes, { bookingRoutes, conversationRoutes, milestoneRoutes, quotationRoutes } from './modules/projects/routes';
import supportRoutes from './modules/support/routes';
// PAYMENTS
import financeRoutes, { invoiceRoutes } from './modules/finance/routes';
import paymentsRoutes, { payPageRoutes } from './modules/payments/routes';
import promotionsRoutes from './modules/promotions/routes';
// AI
import aiRoutes from './modules/ai/routes';
// ADMIN
import adminRoutes from './modules/admin/routes';
// ENGAGEMENT
import addressesRoutes from './modules/addresses/routes';
import devicesRoutes from './modules/devices/routes';
import estimatorRoutes from './modules/estimator/routes';
import notificationsRoutes from './modules/notifications/routes';

/** One route plugin registered under a prefix. */
export interface ModuleRoute {
  /** Owning slice (ARCHITECTURE.md §5). */
  owner: 'FOUNDATION' | 'AUTH' | 'CATALOG' | 'COMMERCE' | 'PROJECTS' | 'PAYMENTS' | 'AI' | 'ADMIN' | 'ENGAGEMENT';
  prefix: string;
  plugin: FastifyPluginAsync;
}

/** Every module route plugin and its prefix (ARCHITECTURE.md §5 "module ownership & route prefixes"). */
export const MODULE_ROUTES: readonly ModuleRoute[] = [
  // FOUNDATION (core)
  { owner: 'FOUNDATION', prefix: '', plugin: healthRoutes }, // GET /health
  { owner: 'FOUNDATION', prefix: '/media', plugin: mediaFileRoutes }, // GET /media/:key, /media/p/:key
  { owner: 'FOUNDATION', prefix: '/api/v1/media', plugin: mediaRoutes },
  { owner: 'FOUNDATION', prefix: '/api/v1/meta', plugin: metaRoutes },
  // AUTH
  { owner: 'AUTH', prefix: '/api/v1/auth', plugin: authRoutes },
  { owner: 'AUTH', prefix: '/api/v1/auth/sms/status', plugin: messagingRoutes },
  { owner: 'AUTH', prefix: '/api/v1/me', plugin: usersRoutes },
  // CATALOG
  { owner: 'CATALOG', prefix: '/api/v1/locations', plugin: locationsRoutes },
  { owner: 'CATALOG', prefix: '/api/v1/catalog', plugin: catalogRoutes },
  { owner: 'CATALOG', prefix: '/api/v1/home', plugin: homeRoutes },
  { owner: 'CATALOG', prefix: '/api/v1/search', plugin: searchRoutes },
  { owner: 'CATALOG', prefix: '/api/v1/reviews', plugin: reviewsRoutes },
  // COMMERCE
  { owner: 'COMMERCE', prefix: '/api/v1/cart', plugin: cartRoutes },
  { owner: 'COMMERCE', prefix: '/api/v1/orders', plugin: ordersRoutes },
  { owner: 'COMMERCE', prefix: '/api/v1/products', plugin: productRoutes }, // GET /api/v1/products/:id (product detail)
  // PROJECTS
  { owner: 'PROJECTS', prefix: '/api/v1/projects', plugin: projectsRoutes },
  { owner: 'PROJECTS', prefix: '/api/v1/quotations', plugin: quotationRoutes },
  { owner: 'PROJECTS', prefix: '/api/v1/bookings', plugin: bookingRoutes },
  { owner: 'PROJECTS', prefix: '/api/v1/conversations', plugin: conversationRoutes },
  { owner: 'PROJECTS', prefix: '/api/v1/milestones', plugin: milestoneRoutes },
  { owner: 'PROJECTS', prefix: '/api/v1/support', plugin: supportRoutes },
  // PAYMENTS
  { owner: 'PAYMENTS', prefix: '/api/v1/payments', plugin: paymentsRoutes },
  { owner: 'PAYMENTS', prefix: '/pay', plugin: payPageRoutes },
  { owner: 'PAYMENTS', prefix: '/api/v1/finance', plugin: financeRoutes },
  { owner: 'PAYMENTS', prefix: '/api/v1/invoices', plugin: invoiceRoutes },
  { owner: 'PAYMENTS', prefix: '/api/v1/promotions', plugin: promotionsRoutes },
  // AI
  { owner: 'AI', prefix: '/api/v1/ai', plugin: aiRoutes },
  // ADMIN
  { owner: 'ADMIN', prefix: '/api/v1/admin', plugin: adminRoutes },
  // ENGAGEMENT
  { owner: 'ENGAGEMENT', prefix: '/api/v1/notifications', plugin: notificationsRoutes },
  { owner: 'ENGAGEMENT', prefix: '/api/v1/me/addresses', plugin: addressesRoutes },
  { owner: 'ENGAGEMENT', prefix: '/api/v1/me/push-tokens', plugin: devicesRoutes },
  { owner: 'ENGAGEMENT', prefix: '/api/v1/estimator', plugin: estimatorRoutes },
];

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,64}$/;

/** TRUST_PROXY → Fastify `trustProxy` (a hop count becomes "trust the first N proxies"). */
function trustProxyOption(setting: typeof env.TRUST_PROXY): boolean | string[] | ((address: string, hop: number) => boolean) {
  if (typeof setting === 'number') return (_address, hop) => hop < setting;
  return setting;
}

/** Builds the Fastify app (plugins + all module routes). Call `app.close()` when done. */
export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: logger as FastifyBaseLogger,
    trustProxy: trustProxyOption(env.TRUST_PROXY),
    requestIdHeader: false,
    genReqId: (req) => {
      const header = req.headers['x-request-id'];
      return typeof header === 'string' && REQUEST_ID_PATTERN.test(header) ? header : randomUUID();
    },
    routerOptions: { ignoreTrailingSlash: true, maxParamLength: 256 },
    bodyLimit: 1024 * 1024,
    return503OnClosing: true,
  });

  registerAuthDecorators(app);
  app.addHook('onSend', async (req, reply) => {
    void reply.header('x-request-id', req.id);
  });

  await app.register(securityPlugin);
  await app.register(corsPlugin);
  await app.register(rateLimitPlugin);
  await app.register(errorHandlerPlugin);
  await app.register(bodyParsersPlugin);

  for (const route of MODULE_ROUTES) {
    await app.register(route.plugin, { prefix: route.prefix });
  }

  return app;
}
