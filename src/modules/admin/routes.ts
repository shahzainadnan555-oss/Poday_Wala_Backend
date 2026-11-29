/**
 * Administration routes - OWNER: WS2 (docs/SINGLE_VENDOR_PLAN.md §4.1). Contract: docs/api/admin.md.
 *
 * Default export → prefix /api/v1/admin (registered in src/app.ts). This file only composes the admin
 * sub-plugins; every route inside them names its permission with adminGuard(...) (admin/common.ts), validates
 * with zod (src/lib/http.ts), maps rows through DTOs and writes adminAudit(...) on every mutation.
 *
 * Note: adminGuard() with no permission admits every admin including FIELD_TEAM-only crew - routes not meant
 * for field staff must name a permission (or use staffGuard() from ./common).
 */
import type { FastifyPluginAsync } from 'fastify';

import { adminAiRoutes } from './ai';
import { adminCatalogRoutes } from './catalog';
import { adminConversationRoutes } from './conversations';
import { adminFinanceRoutes } from './finance';
import { adminJobRoutes } from './jobs';
import { adminMarketingRoutes } from './marketing';
import { adminOperationsRoutes } from './operations';
import { adminOverviewRoutes } from './overview';
import { adminRateCardRoutes } from './rate-cards';
import { adminReviewRoutes } from './reviews';
import { adminSettingsRoutes } from './settings';
import { adminStaffRoutes } from './staff';
import { adminStoreRoutes } from './store';
import { adminSupportRoutes } from './support';
import { adminTeamRoutes } from './team';
import { adminUserRoutes } from './users';

/** Every admin sub-plugin, in registration order. */
export const ADMIN_PLUGINS: readonly FastifyPluginAsync[] = [
  adminOverviewRoutes, // GET /dashboard, /revenue
  adminCatalogRoutes, // /catalog/* (categories, sections, units, services, product moderation views)
  adminStoreRoutes, // /store/products*, /store/delivery-areas
  adminRateCardRoutes, // /rate-cards*
  adminOperationsRoutes, // /notes, /projects*, /quotations*, /bookings (list/detail/cancel), /orders*
  adminJobRoutes, // /bookings/:id/{schedule,team,start,progress,milestones,complete,stop-recurring}, /calendar, /my-jobs
  adminTeamRoutes, // /team*
  adminConversationRoutes, // /conversations*
  adminUserRoutes, // /users*
  adminSupportRoutes, // /support/complaints*
  adminReviewRoutes, // /reviews*
  adminSettingsRoutes, // /settings*, /locations/cities*
  adminStaffRoutes, // /staff*, /audit
  adminFinanceRoutes, // /finance/*
  adminAiRoutes, // /ai/*
  adminMarketingRoutes, // /banners*, /discount-codes*
];

const adminRoutes: FastifyPluginAsync = async (app) => {
  for (const plugin of ADMIN_PLUGINS) await app.register(plugin);
};

export default adminRoutes;
