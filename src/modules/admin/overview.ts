/**
 * Admin - dashboard and revenue. OWNER: WS2. Contract: docs/api/admin.md §1, §2.
 *
 *   GET /dashboard                                  any office staff (not FIELD_TEAM-only); sections null without permission
 *   GET /revenue?from&to&groupBy=day|week|month     FINANCE
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import { authUser } from '../../lib/auth/guards';
import { parseQuery, zDateTime } from '../../lib/http';
import { adminGuard, officeGuard, resolveRange } from './common';
import { buildDashboard } from './dashboard';
import { buildRevenueReport, pkStartOfDateKey } from './revenue';

const DAY_MS = 24 * 3_600_000;

/** "YYYY-MM-DD" (Pakistan day) or a full ISO date-time. A date-only `to` includes that whole day. */
function zDateBound(endOfDay: boolean) {
  return z.union([z.iso.date().transform((day) => new Date(pkStartOfDateKey(day).getTime() + (endOfDay ? DAY_MS : 0))), zDateTime]);
}

const revenueQuery = z.object({
  from: zDateBound(false).optional(),
  to: zDateBound(true).optional(),
  groupBy: z.enum(['day', 'week', 'month']).default('day'),
});

export const adminOverviewRoutes: FastifyPluginAsync = async (app) => {
  app.get('/dashboard', { preHandler: officeGuard() }, async (req) => buildDashboard(authUser(req)));

  app.get('/revenue', { preHandler: adminGuard('FINANCE') }, async (req) => {
    const query = parseQuery(revenueQuery, req);
    const range = resolveRange(query, 30, 400);
    return buildRevenueReport({ ...range, groupBy: query.groupBy });
  });
};
