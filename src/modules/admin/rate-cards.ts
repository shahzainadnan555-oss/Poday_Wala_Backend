/**
 * Admin - service prices (rate cards). Permission CATALOG. OWNER: WS2. Contract: docs/api/admin.md §5.
 *
 *   GET    /rate-cards          ?serviceId&cityId&active&q&page&pageSize
 *   POST   /rate-cards          { key, label, serviceId?, categoryId?, cityId? (null = all cities), unitId, rate, minCharge?, notes?, active? } → 201
 *   PATCH  /rate-cards/:id      partial
 *   DELETE /rate-cards/:id      soft (active = false) when referenced by a saved estimate / project estimate / AI
 *                               design estimate, else deleted → { deleted: boolean, rateCard: RateCardDTO | null }
 *
 * Rate cards are the indicative "From Rs X per sq ft" prices of services (catalog/service-prices.ts) and the
 * labour rates of the cost estimator (looked up by `key`, e.g. "paver_installation" - README "Rate card keys").
 * A service without an active card shows "Price on quotation". A city card wins over the all-cities card.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import { prisma, type Prisma, type Tx } from '../../lib/db';
import { badRequest, conflict, notFound } from '../../lib/errors';
import { idParamsSchema, paginate, pageQuerySchema, parseBody, parseParams, parseQuery, zId, zQueryBoolean, zRupees } from '../../lib/http';
import { formatPKR } from '../../lib/money';
import { adminAudit, adminGuard, contains, iso } from './common';

/** Rate card key: lowercase snake_case, e.g. "paver_installation". */
export const RATE_CARD_KEY_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;

const zKey = z
  .string()
  .trim()
  .min(3)
  .max(60)
  .regex(RATE_CARD_KEY_PATTERN, 'Use lowercase words joined by underscores, e.g. paver_installation.');

const rateCardInclude = {
  service: { select: { id: true, name: true, slug: true } },
  category: { select: { id: true, name: true, slug: true } },
  city: { select: { id: true, name: true } },
  unit: { select: { id: true, code: true, label: true, shortLabel: true } },
} satisfies Prisma.RateCardInclude;

type RateCardRow = Prisma.RateCardGetPayload<{ include: typeof rateCardInclude }>;

/** One rate card (admin view). */
export interface RateCardDTO {
  id: string;
  key: string;
  label: string;
  service: { id: string; name: string; slug: string } | null;
  category: { id: string; name: string; slug: string } | null;
  /** null = all cities */
  city: { id: string; name: string } | null;
  unit: { id: string; code: string; label: string; shortLabel: string };
  rate: number;
  minCharge: number | null;
  notes: string | null;
  source: 'ADMIN' | 'DEMO';
  active: boolean;
  /** e.g. "From Rs 45 per sq ft" (what customers see on the service). */
  priceLabel: string;
  createdAt: string;
  updatedAt: string | null;
}

function toRateCardDTO(row: RateCardRow): RateCardDTO {
  return {
    id: row.id,
    key: row.key,
    label: row.label,
    service: row.service,
    category: row.category,
    city: row.city,
    unit: row.unit,
    rate: row.rate,
    minCharge: row.minCharge,
    notes: row.notes,
    source: row.source,
    active: row.active,
    priceLabel: `From ${formatPKR(row.rate)} ${row.unit.label.toLowerCase()}`,
    createdAt: row.createdAt.toISOString(),
    updatedAt: iso(row.updatedAt),
  };
}

const rateCardBody = z.object({
  key: zKey,
  label: z.string().trim().min(2).max(120),
  serviceId: zId.nullable().optional(),
  categoryId: zId.nullable().optional(),
  /** null / omitted = all cities */
  cityId: zId.nullable().optional(),
  unitId: zId,
  rate: zRupees.min(1, 'Enter a rate of at least Rs 1.').max(10_000_000),
  minCharge: zRupees.min(1).max(100_000_000).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  active: z.boolean().default(true),
});

const rateCardPatch = rateCardBody.partial().extend({ active: z.boolean().optional() });

const listQuerySchema = pageQuerySchema.extend({
  serviceId: zId.optional(),
  cityId: zId.optional(),
  categoryId: zId.optional(),
  active: zQueryBoolean.optional(),
  q: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((value) => (value ? value : undefined)),
});

interface RefsInput {
  serviceId: string | null;
  categoryId: string | null;
  cityId: string | null;
  unitId: string;
}

/** Validates the references; returns the category (taken from the service when not given). */
async function validateRefs(tx: Tx, input: RefsInput): Promise<{ categoryId: string | null }> {
  const [service, category, city, unit] = await Promise.all([
    input.serviceId ? tx.service.findUnique({ where: { id: input.serviceId }, select: { id: true, categoryId: true } }) : null,
    input.categoryId ? tx.category.findUnique({ where: { id: input.categoryId }, select: { id: true } }) : null,
    input.cityId ? tx.city.findUnique({ where: { id: input.cityId }, select: { id: true } }) : null,
    tx.unit.findUnique({ where: { id: input.unitId }, select: { id: true, active: true } }),
  ]);
  const fields: Record<string, string> = {};
  if (input.serviceId && !service) fields.serviceId = 'Choose a service from the list.';
  if (input.categoryId && !category) fields.categoryId = 'Choose a category from the list.';
  if (service && input.categoryId && service.categoryId !== input.categoryId) fields.categoryId = 'The service belongs to another category.';
  if (input.cityId && !city) fields.cityId = 'Choose a city from the list.';
  if (!unit || !unit.active) fields.unitId = 'Choose a unit from the list.';
  const first = Object.values(fields)[0];
  if (first) throw badRequest(first, { fields });
  return { categoryId: input.categoryId ?? service?.categoryId ?? null };
}

/** 409 when another ACTIVE card has the same key, service and city. */
async function assertNoActiveTwin(tx: Tx, card: { id?: string; key: string; serviceId: string | null; cityId: string | null; active: boolean }): Promise<void> {
  if (!card.active) return;
  const twin = await tx.rateCard.findFirst({
    where: { key: card.key, serviceId: card.serviceId, cityId: card.cityId, active: true, ...(card.id ? { id: { not: card.id } } : {}) },
    select: { id: true },
  });
  if (twin) {
    throw conflict('An active price with this key already exists for this service and city. Edit that one instead.', { reason: 'DUPLICATE', rateCardId: twin.id });
  }
}

/** True when a saved estimate, a project's indicative estimate or an AI design estimate refers to the card. */
async function isRateCardReferenced(tx: Tx, id: string): Promise<boolean> {
  const pattern = `%${id}%`;
  const rows = await tx.$queryRaw<Array<{ used: boolean }>>`
    SELECT (
      EXISTS (SELECT 1 FROM "SavedEstimate" WHERE "result"::text LIKE ${pattern})
      OR EXISTS (SELECT 1 FROM "Project" WHERE "indicativeEstimate"::text LIKE ${pattern})
      OR EXISTS (SELECT 1 FROM "AiGeneration" WHERE "estimate"::text LIKE ${pattern})
    ) AS "used"`;
  return rows[0]?.used ?? false;
}

export const adminRateCardRoutes: FastifyPluginAsync = async (app) => {
  const CATALOG = adminGuard('CATALOG');

  app.get('/rate-cards', { preHandler: CATALOG }, async (req) => {
    const query = parseQuery(listQuerySchema, req);
    const where: Prisma.RateCardWhereInput = {
      ...(query.serviceId ? { serviceId: query.serviceId } : {}),
      ...(query.cityId ? { cityId: query.cityId } : {}),
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.active !== undefined ? { active: query.active } : {}),
      ...(query.q ? { OR: [{ key: contains(query.q) }, { label: contains(query.q) }] } : {}),
    };
    return paginate(
      query,
      (args) => prisma.rateCard.findMany({ where, include: rateCardInclude, orderBy: [{ key: 'asc' }, { cityId: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }], ...args }),
      () => prisma.rateCard.count({ where }),
      toRateCardDTO,
    );
  });

  app.get('/rate-cards/:id', { preHandler: CATALOG }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const row = await prisma.rateCard.findUnique({ where: { id }, include: rateCardInclude });
    if (!row) throw notFound('Price not found.');
    return toRateCardDTO(row);
  });

  app.post('/rate-cards', { preHandler: CATALOG }, async (req, reply) => {
    const body = parseBody(rateCardBody, req);
    const row = await prisma.$transaction(async (tx) => {
      const refs = { serviceId: body.serviceId ?? null, categoryId: body.categoryId ?? null, cityId: body.cityId ?? null, unitId: body.unitId };
      const { categoryId } = await validateRefs(tx, refs);
      await assertNoActiveTwin(tx, { key: body.key, serviceId: refs.serviceId, cityId: refs.cityId, active: body.active });
      const created = await tx.rateCard.create({
        data: {
          key: body.key,
          label: body.label,
          serviceId: refs.serviceId,
          categoryId,
          cityId: refs.cityId,
          unitId: body.unitId,
          rate: body.rate,
          minCharge: body.minCharge ?? null,
          notes: body.notes || null,
          active: body.active,
          source: 'ADMIN',
        },
        include: rateCardInclude,
      });
      await adminAudit(req, { action: 'admin.rate_card.create', entityType: 'RateCard', entityId: created.id, after: body }, tx);
      return created;
    });
    return reply.code(201).send(toRateCardDTO(row));
  });

  app.patch('/rate-cards/:id', { preHandler: CATALOG }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(rateCardPatch, req);
    const row = await prisma.$transaction(async (tx) => {
      const before = await tx.rateCard.findUnique({ where: { id } });
      if (!before) throw notFound('Price not found.');
      const refs = {
        serviceId: body.serviceId !== undefined ? body.serviceId : before.serviceId,
        categoryId: body.categoryId !== undefined ? body.categoryId : body.serviceId !== undefined && body.serviceId !== before.serviceId ? null : before.categoryId,
        cityId: body.cityId !== undefined ? body.cityId : before.cityId,
        unitId: body.unitId ?? before.unitId,
      };
      const { categoryId } = await validateRefs(tx, refs);
      const key = body.key ?? before.key;
      await assertNoActiveTwin(tx, { id, key, serviceId: refs.serviceId, cityId: refs.cityId, active: body.active ?? before.active });
      const updated = await tx.rateCard.update({
        where: { id },
        data: {
          key,
          label: body.label ?? before.label,
          serviceId: refs.serviceId,
          categoryId,
          cityId: refs.cityId,
          unitId: refs.unitId,
          rate: body.rate ?? before.rate,
          minCharge: body.minCharge !== undefined ? body.minCharge : before.minCharge,
          notes: body.notes !== undefined ? body.notes || null : before.notes,
          active: body.active ?? before.active,
          // An admin edit makes a demo card an owner-managed one.
          source: 'ADMIN',
        },
        include: rateCardInclude,
      });
      await adminAudit(req, { action: 'admin.rate_card.update', entityType: 'RateCard', entityId: id, before, after: body }, tx);
      return updated;
    });
    return toRateCardDTO(row);
  });

  app.delete('/rate-cards/:id', { preHandler: CATALOG }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return prisma.$transaction(async (tx) => {
      const before = await tx.rateCard.findUnique({ where: { id } });
      if (!before) throw notFound('Price not found.');
      if (await isRateCardReferenced(tx, id)) {
        const row = await tx.rateCard.update({ where: { id }, data: { active: false }, include: rateCardInclude });
        await adminAudit(req, { action: 'admin.rate_card.deactivate', entityType: 'RateCard', entityId: id, before: { active: before.active }, after: { active: false, reason: 'IN_USE' } }, tx);
        return { deleted: false, rateCard: toRateCardDTO(row) };
      }
      await tx.rateCard.delete({ where: { id } });
      await adminAudit(req, { action: 'admin.rate_card.delete', entityType: 'RateCard', entityId: id, before }, tx);
      return { deleted: true, rateCard: null };
    });
  });
};
