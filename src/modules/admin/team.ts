/**
 * Admin - Poday Wala team members (crews). OWNER: WS2. Contract: docs/api/admin.md §9. Permission PROJECTS.
 *
 * A TeamMember may be linked to a staff login (`userId`, an ADMIN user; unique) - that is how a FIELD_TEAM
 * user sees "their" jobs. Deactivation keeps existing assignments.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import { authUser, hasAdminPermission } from '../../lib/auth/guards';
import { isUniqueViolation, prisma, type Prisma } from '../../lib/db';
import { badRequest, conflict, notFound } from '../../lib/errors';
import { assertNotHouseUser } from '../../lib/house';
import { idParamsSchema, paginate, parseBody, parseParams, parseQuery, zId, zQueryBoolean } from '../../lib/http';
import { maskPhone, normalizePkMobile } from '../../lib/phone';
import { adminAudit, adminGuard, contains, listQuery, orderBy } from './common';

const teamInclude = {
  _count: { select: { assignments: { where: { booking: { status: { in: ['CONFIRMED', 'SCHEDULED', 'IN_PROGRESS', 'AWAITING_CUSTOMER_APPROVAL'] } } } } } },
} satisfies Prisma.TeamMemberInclude;

type TeamRow = Prisma.TeamMemberGetPayload<{ include: typeof teamInclude }>;

/** TeamMemberDTO (docs/api/admin.md §9). */
async function toTeamMemberDTOs(rows: readonly TeamRow[], showPhone: boolean) {
  const userIds = rows.map((r) => r.userId).filter((id): id is string => Boolean(id));
  const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } }) : [];
  const byId = new Map(users.map((u) => [u.id, u]));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    phone: r.phone ? (showPhone ? r.phone : maskPhone(r.phone)) : null,
    roleTitle: r.roleTitle,
    categoryIds: r.categoryIds,
    cityId: r.cityId,
    active: r.active,
    isDemo: r.isDemo,
    user: r.userId ? (byId.get(r.userId) ?? { id: r.userId, name: null, email: null }) : null,
    activeJobCount: r._count.assignments,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}

const zPhone = z
  .string()
  .trim()
  .max(20)
  .transform((value, ctx) => {
    const normalized = normalizePkMobile(value);
    if (!normalized) {
      ctx.addIssue({ code: 'custom', message: 'Enter a Pakistani mobile number, e.g. 0300 1234567.' });
      return z.NEVER;
    }
    return normalized;
  });

const memberBody = z.object({
  name: z.string().trim().min(2).max(120),
  phone: zPhone.nullable().optional(),
  roleTitle: z.string().trim().max(60).nullable().optional(),
  categoryIds: z.array(zId).max(20).default([]),
  cityId: zId.nullable().optional(),
  userId: zId.nullable().optional(),
});

async function validateRefs(input: { categoryIds?: string[] | undefined; cityId?: string | null | undefined; userId?: string | null | undefined }) {
  if (input.categoryIds?.length) {
    const unique = [...new Set(input.categoryIds)];
    if ((await prisma.category.count({ where: { id: { in: unique } } })) !== unique.length) throw badRequest('Choose valid types of work.', { fields: { categoryIds: 'Unknown category.' } });
  }
  if (input.cityId && !(await prisma.city.findUnique({ where: { id: input.cityId }, select: { id: true } }))) throw badRequest('Choose a valid city.', { fields: { cityId: 'Unknown city.' } });
  if (input.userId) {
    await assertNotHouseUser(input.userId);
    const user = await prisma.user.findUnique({ where: { id: input.userId }, select: { roles: true, status: true } });
    if (!user || !user.roles.includes('ADMIN')) throw badRequest('Link a staff login (a user with the ADMIN role).', { fields: { userId: 'Not a staff user.' } });
  }
}

export const adminTeamRoutes: FastifyPluginAsync = async (app) => {
  const PROJECTS = adminGuard('PROJECTS');

  const query = listQuery(['name', 'createdAt'] as const).extend({ active: zQueryBoolean.optional(), cityId: zId.optional(), categoryId: zId.optional() });
  app.get('/team', { preHandler: PROJECTS }, async (req) => {
    const q = parseQuery(query, req);
    const where: Prisma.TeamMemberWhereInput = {
      ...(q.active !== undefined ? { active: q.active } : {}),
      ...(q.cityId ? { cityId: q.cityId } : {}),
      ...(q.categoryId ? { categoryIds: { has: q.categoryId } } : {}),
      ...(q.q ? { OR: [{ name: contains(q.q) }, { roleTitle: contains(q.q) }, { phone: { contains: q.q } }] } : {}),
    };
    const showPhone = hasAdminPermission(authUser(req), 'PROJECTS');
    const page = await paginate(q, (args) => prisma.teamMember.findMany({ where, include: teamInclude, orderBy: orderBy(q.sort, q.sort === 'name' && q.order === 'desc' ? 'asc' : q.order), ...args }), () => prisma.teamMember.count({ where }), (r) => r);
    return { ...page, items: await toTeamMemberDTOs(page.items, showPhone) };
  });

  app.get('/team/:id', { preHandler: PROJECTS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const row = await prisma.teamMember.findUnique({ where: { id }, include: teamInclude });
    if (!row) throw notFound('Team member not found.');
    const [dto] = await toTeamMemberDTOs([row], true);
    const jobs = await prisma.jobAssignment.findMany({
      where: { teamMemberId: id },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: { isLead: true, booking: { select: { id: true, ref: true, status: true, scheduledStart: true, project: { select: { title: true } } } } },
    });
    return { ...dto, jobs: jobs.map((j) => ({ bookingId: j.booking.id, ref: j.booking.ref, status: j.booking.status, title: j.booking.project.title, scheduledStart: j.booking.scheduledStart?.toISOString() ?? null, isLead: j.isLead })) };
  });

  app.post('/team', { preHandler: PROJECTS }, async (req, reply) => {
    const body = parseBody(memberBody, req);
    await validateRefs(body);
    try {
      const row = await prisma.$transaction(async (tx) => {
        const created = await tx.teamMember.create({
          data: { name: body.name, phone: body.phone ?? null, roleTitle: body.roleTitle ?? null, categoryIds: [...new Set(body.categoryIds)], cityId: body.cityId ?? null, userId: body.userId ?? null },
          include: teamInclude,
        });
        await adminAudit(req, { action: 'admin.team.create', entityType: 'TeamMember', entityId: created.id, after: body }, tx);
        return created;
      });
      return reply.code(201).send((await toTeamMemberDTOs([row], true))[0]);
    } catch (error) {
      if (isUniqueViolation(error)) throw conflict('This staff login is already linked to another team member.', { fields: { userId: 'Already linked.' } });
      throw error;
    }
  });

  app.patch('/team/:id', { preHandler: PROJECTS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(memberBody.partial().extend({ active: z.boolean().optional() }), req);
    await validateRefs(body);
    try {
      const row = await prisma.$transaction(async (tx) => {
        const before = await tx.teamMember.findUnique({ where: { id } });
        if (!before) throw notFound('Team member not found.');
        const updated = await tx.teamMember.update({
          where: { id },
          data: {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.phone !== undefined ? { phone: body.phone } : {}),
            ...(body.roleTitle !== undefined ? { roleTitle: body.roleTitle } : {}),
            ...(body.categoryIds !== undefined ? { categoryIds: [...new Set(body.categoryIds)] } : {}),
            ...(body.cityId !== undefined ? { cityId: body.cityId } : {}),
            ...(body.userId !== undefined ? { userId: body.userId } : {}),
            ...(body.active !== undefined ? { active: body.active } : {}),
          },
          include: teamInclude,
        });
        await adminAudit(req, { action: 'admin.team.update', entityType: 'TeamMember', entityId: id, before, after: body }, tx);
        return updated;
      });
      return (await toTeamMemberDTOs([row], true))[0];
    } catch (error) {
      if (isUniqueViolation(error)) throw conflict('This staff login is already linked to another team member.', { fields: { userId: 'Already linked.' } });
      throw error;
    }
  });

  app.post('/team/:id/deactivate', { preHandler: PROJECTS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const row = await prisma.$transaction(async (tx) => {
      const before = await tx.teamMember.findUnique({ where: { id } });
      if (!before) throw notFound('Team member not found.');
      const updated = await tx.teamMember.update({ where: { id }, data: { active: false }, include: teamInclude });
      if (before.active) await adminAudit(req, { action: 'admin.team.deactivate', entityType: 'TeamMember', entityId: id, before: { active: true }, after: { active: false } }, tx);
      return updated;
    });
    return (await toTeamMemberDTOs([row], true))[0];
  });
};
