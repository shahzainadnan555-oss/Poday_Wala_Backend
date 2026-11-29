/**
 * Admin - AI Garden Designer (permission AI). OWNER: ADMIN.
 *
 * Packages CRUD (price 0 = free intro), usage & cost summary (AI module's getAiUsageSummary), generations
 * list (filter FAILED etc.), top users by spend / volume (abuse detection) and credit adjustments
 * (AiCreditTxn ADMIN_ADJUST under the wallet row lock - balances can never go negative).
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import { AiGenKind, AiGenStatus, prisma, Prisma } from '../../lib/db';
import { AppError, conflict, notFound } from '../../lib/errors';
import { idParamsSchema, paginate, parseBody, parseParams, parseQuery, zId, zQueryBoolean, zRupees } from '../../lib/http';
import { lockWallet } from '../ai/credits';
import { getAiUsageSummary, SIMULATOR_MODEL } from '../ai/usage';
import { mediaUrlOrNull } from '../media/service';
import { notify } from '../notifications/service';
import { adminAudit, adminGuard, dateRangeShape, iso, listQuery, orderBy, resolveRange, toUserRef, userRefSelect } from './common';

const packageBody = z.object({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9_]{2,40}$/, 'Use capital letters, digits and underscores.'),
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(1000).nullable().optional(),
  price: zRupees,
  generationCredits: z.number().int().min(0).max(1000),
  editCredits: z.number().int().min(0).max(1000),
  includesMaterialReport: z.boolean().default(false),
  validityDays: z.number().int().min(1).max(3650).nullable().optional(),
  perUserLimit: z.number().int().min(1).max(1000).nullable().optional(),
  active: z.boolean().default(true),
  sortOrder: z.number().int().min(0).max(10_000).default(0),
});

function packageDTO(pkg: Prisma.AiPackageGetPayload<object>, completedPurchases: number) {
  return {
    id: pkg.id,
    code: pkg.code,
    name: pkg.name,
    description: pkg.description,
    price: pkg.price,
    isFree: pkg.price === 0,
    generationCredits: pkg.generationCredits,
    editCredits: pkg.editCredits,
    includesMaterialReport: pkg.includesMaterialReport,
    validityDays: pkg.validityDays,
    perUserLimit: pkg.perUserLimit,
    active: pkg.active,
    sortOrder: pkg.sortOrder,
    completedPurchases,
    updatedAt: pkg.updatedAt.toISOString(),
  };
}

const adjustBody = z
  .object({
    userId: zId,
    generationDelta: z.number().int().min(-1000).max(1000).default(0),
    editDelta: z.number().int().min(-1000).max(1000).default(0),
    note: z.string().trim().min(3, 'Explain the adjustment.').max(500),
  })
  .refine((v) => v.generationDelta !== 0 || v.editDelta !== 0, { message: 'Change at least one credit balance.', path: ['generationDelta'] });

export const adminAiRoutes: FastifyPluginAsync = async (app) => {
  const AI = adminGuard('AI');

  // ---- packages
  app.get('/ai/packages', { preHandler: AI }, async () => {
    const [rows, counts] = await Promise.all([
      prisma.aiPackage.findMany({ orderBy: [{ sortOrder: 'asc' }, { price: 'asc' }] }),
      prisma.aiPurchase.groupBy({ by: ['aiPackageId'], where: { status: 'COMPLETED' }, _count: { _all: true } }),
    ]);
    const countOf = new Map(counts.map((c) => [c.aiPackageId, c._count._all]));
    return { items: rows.map((pkg) => packageDTO(pkg, countOf.get(pkg.id) ?? 0)) };
  });

  app.post('/ai/packages', { preHandler: AI }, async (req, reply) => {
    const body = parseBody(packageBody, req);
    const pkg = await prisma.$transaction(async (tx) => {
      const created = await tx.aiPackage.create({ data: { ...body, description: body.description ?? null, validityDays: body.validityDays ?? null, perUserLimit: body.perUserLimit ?? null } });
      await adminAudit(req, { action: 'admin.ai.package.create', entityType: 'AiPackage', entityId: created.id, after: body }, tx);
      return created;
    });
    return reply.code(201).send(packageDTO(pkg, 0));
  });

  app.patch('/ai/packages/:id', { preHandler: AI }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(packageBody.omit({ code: true }).partial(), req);
    const pkg = await prisma.$transaction(async (tx) => {
      const before = await tx.aiPackage.findUnique({ where: { id } });
      if (!before) throw notFound('AI package not found.');
      const updated = await tx.aiPackage.update({ where: { id }, data: body });
      await adminAudit(req, { action: 'admin.ai.package.update', entityType: 'AiPackage', entityId: id, before, after: body }, tx);
      return updated;
    });
    return packageDTO(pkg, await prisma.aiPurchase.count({ where: { aiPackageId: id, status: 'COMPLETED' } }));
  });

  app.delete('/ai/packages/:id', { preHandler: AI }, async (req, reply) => {
    const { id } = parseParams(idParamsSchema, req);
    await prisma.$transaction(async (tx) => {
      const before = await tx.aiPackage.findUnique({ where: { id } });
      if (!before) throw notFound('AI package not found.');
      const used = (await tx.aiPurchase.count({ where: { aiPackageId: id } })) + (await tx.aiCreditTxn.count({ where: { aiPackageId: id } }));
      if (used > 0) throw conflict('This package has been purchased or granted. Deactivate it instead of deleting it.', { reason: 'IN_USE' });
      await tx.aiPackage.delete({ where: { id } });
      await adminAudit(req, { action: 'admin.ai.package.delete', entityType: 'AiPackage', entityId: id, before }, tx);
    });
    return reply.code(204).send();
  });

  // ---- usage & cost
  app.get('/ai/usage', { preHandler: AI }, async (req) => {
    const range = resolveRange(parseQuery(z.object(dateRangeShape), req), 30, 400);
    return getAiUsageSummary(range.from, range.to);
  });

  // ---- generations
  const generationQuery = listQuery(['createdAt', 'completedAt'] as const).extend({
    status: z.enum(AiGenStatus).optional(),
    kind: z.enum(AiGenKind).optional(),
    userId: zId.optional(),
    isSimulated: zQueryBoolean.optional(),
    ...dateRangeShape,
  });
  app.get('/ai/generations', { preHandler: AI }, async (req) => {
    const query = parseQuery(generationQuery, req);
    const where: Prisma.AiGenerationWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.kind ? { kind: query.kind } : {}),
      ...(query.userId ? { session: { userId: query.userId } } : {}),
      ...(query.isSimulated !== undefined ? { isSimulated: query.isSimulated } : {}),
      ...(query.from || query.to ? { createdAt: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lt: query.to } : {}) } } : {}),
      ...(query.q ? { OR: [{ errorCode: { contains: query.q, mode: 'insensitive' } }, { error: { contains: query.q, mode: 'insensitive' } }, { session: { ref: { contains: query.q, mode: 'insensitive' } } }] } : {}),
    };
    const sort = query.sort === 'completedAt' ? [{ completedAt: { sort: query.order, nulls: 'last' } }, { id: query.order }] : orderBy(query.sort, query.order);
    return paginate(
      query,
      (args) =>
        prisma.aiGeneration.findMany({
          where,
          orderBy: sort as Prisma.AiGenerationOrderByWithRelationInput[],
          ...args,
          include: {
            session: { select: { id: true, ref: true, user: { select: userRefSelect } } },
            resultMedia: { select: { storageKey: true, visibility: true } },
            aiRequests: { select: { costPkr: true, costUsdMicros: true } },
          },
        }),
      () => prisma.aiGeneration.count({ where }),
      (row) => ({
        id: row.id,
        kind: row.kind,
        status: row.status,
        style: row.style,
        instruction: row.instruction,
        model: row.model,
        errorCode: row.errorCode,
        error: row.error,
        isSimulated: row.isSimulated,
        session: { id: row.session.id, ref: row.session.ref },
        user: toUserRef(row.session.user),
        resultUrl: mediaUrlOrNull(row.resultMedia),
        label: 'AI visual concept - not a construction drawing',
        cost: { pkr: row.aiRequests.reduce((s, r) => s + r.costPkr, 0), usdMicros: row.aiRequests.reduce((s, r) => s + r.costUsdMicros, 0) },
        createdAt: row.createdAt.toISOString(),
        completedAt: iso(row.completedAt),
      }),
    );
  });

  // ---- top users (abuse detection)
  app.get('/ai/top-users', { preHandler: AI }, async (req) => {
    const query = parseQuery(z.object({ ...dateRangeShape, sort: z.enum(['cost', 'requests', 'failed']).default('cost'), limit: z.coerce.number().int().min(1).max(100).default(20) }), req);
    const range = resolveRange(query, 30, 400);
    const sortColumn = query.sort === 'requests' ? Prisma.sql`requests` : query.sort === 'failed' ? Prisma.sql`failed` : Prisma.sql`"costUsdMicros"`;
    const rows = await prisma.$queryRaw<Array<{ userId: string; requests: bigint; failed: bigint; costUsdMicros: bigint | null; costPkr: bigint | null; images: bigint | null; lastAt: Date }>>(Prisma.sql`
      SELECT "userId", COUNT(*)::bigint AS requests, COUNT(*) FILTER (WHERE "status" = 'FAILED')::bigint AS failed,
             SUM("costUsdMicros")::bigint AS "costUsdMicros", SUM("costPkr")::bigint AS "costPkr", SUM(COALESCE("imageCount", 0))::bigint AS images, MAX("createdAt") AS "lastAt"
      FROM "AiRequest"
      WHERE "createdAt" >= ${range.from} AND "createdAt" < ${range.to} AND "model" <> ${SIMULATOR_MODEL}
      GROUP BY "userId" ORDER BY ${sortColumn} DESC NULLS LAST LIMIT ${query.limit}`);
    const users = await prisma.user.findMany({ where: { id: { in: rows.map((r) => r.userId) } }, select: { ...userRefSelect, aiCreditWallet: { select: { generationCredits: true, editCredits: true } } } });
    const byId = new Map(users.map((u) => [u.id, u]));
    const generations = rows.length
      ? await prisma.aiGeneration.groupBy({ by: ['sessionId'], where: { createdAt: { gte: range.from, lt: range.to }, session: { userId: { in: rows.map((r) => r.userId) } } }, _count: { _all: true } })
      : [];
    const sessions = generations.length ? await prisma.aiDesignSession.findMany({ where: { id: { in: generations.map((g) => g.sessionId) } }, select: { id: true, userId: true } }) : [];
    const userOfSession = new Map(sessions.map((s) => [s.id, s.userId]));
    const genCount = new Map<string, number>();
    for (const g of generations) {
      const userId = userOfSession.get(g.sessionId);
      if (userId) genCount.set(userId, (genCount.get(userId) ?? 0) + g._count._all);
    }
    return {
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      items: rows.map((r) => {
        const user = byId.get(r.userId);
        return {
          user: toUserRef(user),
          wallet: user?.aiCreditWallet ?? null,
          requests: Number(r.requests),
          failedRequests: Number(r.failed),
          generations: genCount.get(r.userId) ?? 0,
          images: Number(r.images ?? 0),
          cost: { usdMicros: Number(r.costUsdMicros ?? 0), usd: Math.round(Number(r.costUsdMicros ?? 0) / 10_000) / 100, pkr: Number(r.costPkr ?? 0) },
          lastRequestAt: new Date(r.lastAt).toISOString(),
        };
      }),
    };
  });

  // ---- credit adjustments
  app.get('/ai/credit-adjustments', { preHandler: AI }, async (req) => {
    const query = parseQuery(listQuery(['createdAt'] as const).extend({ userId: zId.optional() }), req);
    const where: Prisma.AiCreditTxnWhereInput = { kind: 'ADMIN_ADJUST', ...(query.userId ? { userId: query.userId } : {}) };
    return paginate(
      query,
      (args) => prisma.aiCreditTxn.findMany({ where, orderBy: orderBy(query.sort, query.order), ...args, include: { user: { select: userRefSelect } } }),
      () => prisma.aiCreditTxn.count({ where }),
      (t) => ({ id: t.id, user: toUserRef(t.user), generationDelta: t.generationDelta, editDelta: t.editDelta, note: t.note, createdAt: t.createdAt.toISOString() }),
    );
  });

  app.post('/ai/credit-adjustments', { preHandler: AI }, async (req, reply) => {
    const body = parseBody(adjustBody, req);
    const user = await prisma.user.findUnique({ where: { id: body.userId }, select: { id: true, status: true } });
    if (!user || user.status === 'DELETED') throw notFound('User not found.');
    const result = await prisma.$transaction(async (tx) => {
      const wallet = await lockWallet(tx, body.userId);
      const generationCredits = wallet.generationCredits + body.generationDelta;
      const editCredits = wallet.editCredits + body.editDelta;
      if (generationCredits < 0 || editCredits < 0) {
        throw new AppError('CREDITS_WOULD_BE_NEGATIVE', 'This would make the balance negative.', { statusCode: 409, details: { generationCredits: wallet.generationCredits, editCredits: wallet.editCredits } });
      }
      const updated = await tx.aiCreditWallet.update({ where: { userId: body.userId }, data: { generationCredits, editCredits } });
      const txn = await tx.aiCreditTxn.create({ data: { userId: body.userId, kind: 'ADMIN_ADJUST', generationDelta: body.generationDelta, editDelta: body.editDelta, reportDelta: 0, note: body.note } });
      await adminAudit(
        req,
        { action: 'admin.ai.credit_adjust', entityType: 'AiCreditWallet', entityId: wallet.id, before: { generationCredits: wallet.generationCredits, editCredits: wallet.editCredits }, after: { generationCredits, editCredits, userId: body.userId, note: body.note } },
        tx,
      );
      return { txn, wallet: updated };
    });
    if (body.generationDelta > 0 || body.editDelta > 0) {
      await notify({ userId: body.userId, type: 'AI_CREDITS_ADDED', title: 'AI design credits added', body: 'Poday Wala added credits to your AI Garden Designer balance.', category: 'AI', data: { route: '/design/packages' } });
    }
    return reply.code(201).send({
      id: result.txn.id,
      userId: body.userId,
      generationDelta: body.generationDelta,
      editDelta: body.editDelta,
      note: body.note,
      wallet: { generationCredits: result.wallet.generationCredits, editCredits: result.wallet.editCredits, reportCredits: result.wallet.reportCredits },
      createdAt: result.txn.createdAt.toISOString(),
    });
  });
};
