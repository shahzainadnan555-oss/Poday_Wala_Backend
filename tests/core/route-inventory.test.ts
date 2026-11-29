/**
 * Route inventory (WS2, agreed with the lead): the single-vendor app registers no seller / marketplace API.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildTestApp } from '../helpers';

const REMOVED_PREFIXES = [
  '/api/v1/pro',
  '/api/v1/supplier',
  '/api/v1/subscriptions',
  '/api/v1/promotions/sponsored',
  '/api/v1/catalog/professionals',
  '/api/v1/catalog/suppliers',
  '/api/v1/finance/admin',
  '/api/v1/finance/statements',
];

const REMOVED_ADMIN_ROUTES = [
  '/api/v1/admin/verifications',
  '/api/v1/admin/catalog/professionals',
  '/api/v1/admin/catalog/suppliers',
  '/api/v1/admin/finance/commission-rules',
  '/api/v1/admin/finance/commission-records',
  '/api/v1/admin/finance/settlements',
  '/api/v1/admin/finance/plans',
  '/api/v1/admin/finance/subscriptions',
];

describe('route inventory', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp();
  });

  afterAll(async () => {
    await app.close();
  });

  const has = (method: string, url: string) => app.hasRoute({ method: method as 'GET', url });

  it('has no seller, marketplace or payout routes', () => {
    const removed: Array<[string, string]> = [
      ['GET', '/api/v1/pro/leads'],
      ['GET', '/api/v1/pro/jobs'],
      ['GET', '/api/v1/pro/profile'],
      ['GET', '/api/v1/supplier/orders'],
      ['GET', '/api/v1/supplier/products'],
      ['GET', '/api/v1/supplier/store'],
      ['GET', '/api/v1/subscriptions/plans'],
      ['GET', '/api/v1/promotions/sponsored/options'],
      ['GET', '/api/v1/catalog/professionals'],
      ['GET', '/api/v1/catalog/suppliers'],
      ['GET', '/api/v1/finance/admin/payments'],
      ['GET', '/api/v1/finance/statements'],
      ['POST', '/api/v1/projects/:id/invite'],
    ];
    for (const [method, url] of removed) expect(has(method, url), `${method} ${url}`).toBe(false);
    expect(REMOVED_PREFIXES.length).toBe(8);
  });

  it('has no removed admin endpoints, but has the single-vendor admin API', () => {
    for (const url of REMOVED_ADMIN_ROUTES) expect(has('GET', url), url).toBe(false);
    for (const [method, url] of [
      ['POST', '/api/v1/admin/projects/:id/invite'],
      ['POST', '/api/v1/admin/catalog/products/:id/approve'],
    ] as const) {
      expect(has(method, url), url).toBe(false);
    }
    for (const [method, url] of [
      ['POST', '/api/v1/admin/projects/:id/quotation'],
      ['PUT', '/api/v1/admin/bookings/:id/team'],
      ['GET', '/api/v1/admin/my-jobs'],
      ['POST', '/api/v1/admin/orders/:id/status'],
      ['GET', '/api/v1/admin/team'],
      ['GET', '/api/v1/admin/conversations'],
      ['GET', '/api/v1/admin/dashboard'],
      ['GET', '/api/v1/admin/store/products'],
      ['GET', '/api/v1/admin/settings'],
      ['GET', '/api/v1/admin/staff'],
    ] as const) {
      expect(has(method, url), `${method} ${url}`).toBe(true);
    }
  });

  it('answers 404 for removed routes', async () => {
    for (const url of ['/api/v1/pro/leads', '/api/v1/supplier/orders', '/api/v1/subscriptions/plans', '/api/v1/admin/verifications']) {
      expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(404);
    }
  });
});
