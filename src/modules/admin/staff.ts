/**
 * Admin - staff accounts (§19) and the audit log (§20). SUPER_ADMIN only. OWNER: WS2. Contract: docs/api/admin.md.
 *
 *   GET  /staff                 ?q&permission&page    users with role ADMIN (+ linked TeamMember)
 *   POST /staff                 { name, email, phone?, permissions }
 *        Creates the user (or attaches to the existing account with that email), adds ADMIN (CUSTOMER kept),
 *        sets the permissions and - when the account has no usable password - emails a set-password code via
 *        the reset-code flow (EmailToken RESET_PASSWORD; the staff member uses /reset-password).
 *   POST /staff/:id/remove      {}  removes ADMIN + permissions, revokes sessions (never the last super admin)
 *   GET  /audit                 ?actorUserId&entityType&entityId&action&from&to&page
 *
 * Permission changes of an existing staff member: PUT /users/:id/admin-permissions (admin/users.ts).
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import { authUser } from '../../lib/auth/guards';
import { revokeAllSessions } from '../../lib/auth/tokens';
import { AdminPermission, isUniqueViolation, prisma, type Prisma, type Role } from '../../lib/db';
import { conflict, forbidden, notFound } from '../../lib/errors';
import { idParamsSchema, paginate, parseBody, parseParams, parseQuery, zId } from '../../lib/http';
import { assertNotHouseUser } from '../../lib/house';
import { logger } from '../../lib/logger';
import { zPkMobile } from '../../lib/phone';
import { issueEmailCode } from '../auth/email-codes';
import { emailOwnership, factorUserSelect } from '../auth/policy';
import { renderBrandedEmail } from '../messaging/templates';
import { adminAudit, adminGuard, contains, dateRangeShape, iso, isUuid, listQuery, toUserRef, userRefSelect } from './common';
import { assertNotLastSuperAdmin, lockSuperAdmins } from './users';

// ---------------------------------------------------------------------------------------------------
// DTO
// ---------------------------------------------------------------------------------------------------

const staffSelect = {
  ...userRefSelect,
  roles: true,
  activeRole: true,
  adminPermissions: true,
  emailVerifiedAt: true,
  passwordHash: true,
  passwordInvalidatedAt: true,
  lastLoginAt: true,
  createdAt: true,
} satisfies Prisma.UserSelect;
type StaffRow = Prisma.UserGetPayload<{ select: typeof staffSelect }>;

type TeamMemberRef = { id: string; name: string; roleTitle: string | null; active: boolean };

function toStaffDTO(row: StaffRow, teamMember: TeamMemberRef | null) {
  return {
    ...toUserRef(row)!,
    roles: row.roles,
    activeRole: row.activeRole,
    isStaff: row.roles.includes('ADMIN'),
    adminPermissions: row.adminPermissions,
    isSuperAdmin: row.adminPermissions.includes('SUPER_ADMIN'),
    emailVerified: row.emailVerifiedAt !== null,
    hasPassword: row.passwordHash !== null && row.passwordInvalidatedAt === null,
    lastLoginAt: iso(row.lastLoginAt),
    createdAt: row.createdAt.toISOString(),
    teamMember,
  };
}
export type StaffDTO = ReturnType<typeof toStaffDTO>;

async function teamMembersFor(userIds: string[]): Promise<Map<string, TeamMemberRef>> {
  if (userIds.length === 0) return new Map();
  const rows = await prisma.teamMember.findMany({ where: { userId: { in: userIds } }, select: { id: true, userId: true, name: true, roleTitle: true, active: true } });
  return new Map(rows.map((r) => [r.userId as string, { id: r.id, name: r.name, roleTitle: r.roleTitle, active: r.active }]));
}

async function loadStaff(id: string): Promise<StaffDTO> {
  const row = await prisma.user.findUnique({ where: { id }, select: staffSelect });
  if (!row) throw notFound('Staff member not found.');
  return toStaffDTO(row, (await teamMembersFor([id])).get(id) ?? null);
}

// ---------------------------------------------------------------------------------------------------
// Set-password email (reset-code flow)
// ---------------------------------------------------------------------------------------------------

/** Outcome of the set-password email of POST /staff. */
export interface SetPasswordEmailDTO {
  sent: boolean;
  /** Why no email was sent: HAS_PASSWORD (they already sign in with a password), EMAIL_NOT_VERIFIED
   * (unconfirmed address on an account with another sign-in method - they keep using that), SEND_FAILED. */
  reason: 'HAS_PASSWORD' | 'EMAIL_NOT_VERIFIED' | 'SEND_FAILED' | null;
  expiresAt: string | null;
}

async function sendSetPasswordEmail(userId: string, ip: string | null): Promise<SetPasswordEmailDTO> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, name: true, passwordHash: true, passwordInvalidatedAt: true, ...factorUserSelect } });
  if (user.passwordHash && !user.passwordInvalidatedAt) return { sent: false, reason: 'HAS_PASSWORD', expiresAt: null };
  if (!user.email) return { sent: false, reason: 'SEND_FAILED', expiresAt: null };
  if (emailOwnership(user) === 'UNVERIFIED_PROTECTED') return { sent: false, reason: 'EMAIL_NOT_VERIFIED', expiresAt: null };
  const first = user.name?.trim().split(/\s+/)[0];
  try {
    const issued = await issueEmailCode({
      email: user.email,
      purpose: 'RESET_PASSWORD',
      userId: user.id,
      ip,
      render: (code, minutes, supportEmail) =>
        renderBrandedEmail('Set your Poday Wala staff password', {
          preheader: `Your code to set a password expires in ${minutes} minutes.`,
          heading: 'Welcome to the Poday Wala team',
          paragraphs: [
            first ? `Hi ${first},` : 'Hi,',
            'A staff account was created for you in the Poday Wala app. Open the app, choose "Forgot password" → "I have a code", and enter this code with your email address to choose your password.',
          ],
          code,
          note: `The code expires in ${minutes} minutes. If it expires, use "Forgot password" in the app to get a new one. Never share it with anyone.`,
          supportEmail,
        }),
    });
    return { sent: true, reason: null, expiresAt: issued.expiresAt.toISOString() };
  } catch (error) {
    logger.warn({ err: error, userId }, 'Staff set-password email not sent');
    return { sent: false, reason: 'SEND_FAILED', expiresAt: null };
  }
}

// ---------------------------------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------------------------------

const zPermissions = z
  .array(z.enum(AdminPermission))
  .min(1, 'Choose at least one permission.')
  .max(11)
  .refine((perms) => new Set(perms).size === perms.length, { message: 'Permissions must be unique.' });

const staffListQuery = listQuery(['createdAt', 'name', 'email', 'lastLoginAt'] as const).extend({
  permission: z.enum(AdminPermission).optional(),
});

const createStaffBody = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
  phone: zPkMobile.optional(),
  permissions: zPermissions,
});

const auditQuery = listQuery(['createdAt'] as const)
  .omit({ q: true, sort: true })
  .extend({
    actorUserId: zId.optional(),
    entityType: z.string().trim().min(1).max(100).optional(),
    entityId: z.string().trim().min(1).max(200).optional(),
    /** Exact action, or a prefix ending in "." / "*" (e.g. "admin.store." or "admin.store*"). */
    action: z.string().trim().min(1).max(200).optional(),
    ...dateRangeShape,
  })
  .refine((value) => !value.from || !value.to || value.from < value.to, { message: 'The end must be after the start.', path: ['to'] });

// ---------------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------------

export const adminStaffRoutes: FastifyPluginAsync = async (app) => {
  const SUPER = adminGuard('SUPER_ADMIN');

  app.get('/staff', { preHandler: SUPER }, async (req) => {
    const query = parseQuery(staffListQuery, req);
    const and: Prisma.UserWhereInput[] = [{ roles: { has: 'ADMIN' } }, { status: { not: 'DELETED' } }];
    if (query.permission) and.push({ adminPermissions: { has: query.permission } });
    if (query.q) and.push({ OR: [...(isUuid(query.q) ? [{ id: query.q }] : []), { name: contains(query.q) }, { email: contains(query.q.toLowerCase()) }] });
    const where: Prisma.UserWhereInput = { AND: and };
    const sortOrder =
      query.sort === 'lastLoginAt' || query.sort === 'name' || query.sort === 'email'
        ? [{ [query.sort]: { sort: query.order, nulls: 'last' as const } }, { id: query.order }]
        : [{ createdAt: query.order }, { id: query.order }];
    const page = await paginate(
      query,
      (args) => prisma.user.findMany({ where, select: staffSelect, orderBy: sortOrder as Prisma.UserOrderByWithRelationInput[], ...args }),
      () => prisma.user.count({ where }),
    );
    const members = await teamMembersFor(page.items.map((u) => u.id));
    return { ...page, items: page.items.map((row) => toStaffDTO(row, members.get(row.id) ?? null)) };
  });

  app.post('/staff', { preHandler: SUPER }, async (req, reply) => {
    const body = parseBody(createStaffBody, req);
    let result: { userId: string; created: boolean };
    try {
      result = await prisma.$transaction(async (tx) => {
        const existing = await tx.user.findUnique({ where: { email: body.email }, select: { id: true, name: true, phone: true, roles: true, activeRole: true, adminPermissions: true, status: true } });
        if (existing) {
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${existing.id}::uuid FOR UPDATE`;
          await assertNotHouseUser(existing.id, tx); // 409 HOUSE_ACCOUNT
          if (existing.status === 'DELETED') throw conflict('This account was deleted. Use a different email address.', { reason: 'ACCOUNT_DELETED', fields: { email: 'This account was deleted.' } });
          if (existing.status === 'SUSPENDED') throw conflict('This account is suspended. Reactivate it first.', { reason: 'ACCOUNT_SUSPENDED', fields: { email: 'This account is suspended.' } });
          if (existing.roles.includes('ADMIN')) {
            throw conflict('This person is already a staff member. Change their permissions instead.', { reason: 'ALREADY_STAFF', staffUserId: existing.id, fields: { email: 'Already a staff member.' } });
          }
          // SINGLE-VENDOR: only CUSTOMER and ADMIN are active roles.
          const roles: Role[] = ['CUSTOMER', 'ADMIN'];
          const activeRole: Role = roles.includes(existing.activeRole) ? existing.activeRole : 'CUSTOMER';
          await tx.user.update({
            where: { id: existing.id },
            data: { roles, activeRole, adminPermissions: body.permissions, ...(existing.name ? {} : { name: body.name }), ...(!existing.phone && body.phone ? { phone: body.phone } : {}) },
          });
          await adminAudit(
            req,
            {
              action: 'admin.staff.create',
              entityType: 'User',
              entityId: existing.id,
              before: { roles: existing.roles, adminPermissions: existing.adminPermissions },
              after: { roles, adminPermissions: body.permissions, attachedToExistingAccount: true },
            },
            tx,
          );
          return { userId: existing.id, created: false };
        }
        const user = await tx.user.create({
          data: {
            name: body.name,
            email: body.email,
            phone: body.phone ?? null,
            roles: ['CUSTOMER', 'ADMIN'],
            activeRole: 'ADMIN',
            adminPermissions: body.permissions,
            identities: { create: { provider: 'EMAIL', providerUserId: body.email, email: body.email, verifiedAt: null } },
          },
          select: { id: true },
        });
        await adminAudit(
          req,
          { action: 'admin.staff.create', entityType: 'User', entityId: user.id, after: { name: body.name, email: body.email, roles: ['CUSTOMER', 'ADMIN'], adminPermissions: body.permissions, attachedToExistingAccount: false } },
          tx,
        );
        return { userId: user.id, created: true };
      });
    } catch (error) {
      if (isUniqueViolation(error, 'phone')) throw conflict('This mobile number belongs to another account.', { fields: { phone: 'Already used by another account.' } });
      if (isUniqueViolation(error)) throw conflict('An account with these details already exists. Please refresh and try again.');
      throw error;
    }
    const setPasswordEmail = await sendSetPasswordEmail(result.userId, req.ip ?? null);
    return reply.code(201).send({ staff: await loadStaff(result.userId), created: result.created, setPasswordEmail });
  });

  app.post('/staff/:id/remove', { preHandler: SUPER }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    if (id === authUser(req).id) throw forbidden('You cannot remove your own staff access.', { reason: 'SELF_ACTION' });
    const sessionsRevoked = await prisma.$transaction(async (tx) => {
      await lockSuperAdmins(tx); // before the row lock (no deadlock between concurrent removals)
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id}::uuid FOR UPDATE`;
      const user = await tx.user.findUnique({ where: { id }, select: { id: true, roles: true, activeRole: true, adminPermissions: true, status: true } });
      if (!user || user.status === 'DELETED') throw notFound('Staff member not found.');
      await assertNotHouseUser(user.id, tx);
      if (!user.roles.includes('ADMIN')) throw conflict('This person is not a staff member.', { reason: 'NOT_STAFF' });
      await assertNotLastSuperAdmin(tx, user.id);
      const roles: Role[] = [...new Set<Role>(['CUSTOMER', ...user.roles.filter((r) => r !== 'ADMIN')])];
      const activeRole: Role = roles.includes(user.activeRole) ? user.activeRole : 'CUSTOMER';
      await tx.user.update({ where: { id }, data: { roles, activeRole, adminPermissions: [] } });
      const revoked = await revokeAllSessions(id, 'ADMIN_STAFF_REMOVED', {}, tx);
      await adminAudit(
        req,
        { action: 'admin.staff.remove', entityType: 'User', entityId: id, before: { roles: user.roles, activeRole: user.activeRole, adminPermissions: user.adminPermissions }, after: { roles, activeRole, adminPermissions: [], sessionsRevoked: revoked } },
        tx,
      );
      return revoked;
    });
    return { staff: await loadStaff(id), sessionsRevoked };
  });

  // ---- audit log (§20)
  app.get('/audit', { preHandler: SUPER }, async (req) => {
    const query = parseQuery(auditQuery, req);
    const and: Prisma.AuditLogWhereInput[] = [];
    if (query.actorUserId) and.push({ actorUserId: query.actorUserId });
    if (query.entityType) and.push({ entityType: query.entityType });
    if (query.entityId) and.push({ entityId: query.entityId });
    if (query.action) {
      if (query.action.endsWith('*')) and.push({ action: { startsWith: query.action.slice(0, -1) } });
      else if (query.action.endsWith('.')) and.push({ action: { startsWith: query.action } });
      else and.push({ action: query.action });
    }
    if (query.from) and.push({ createdAt: { gte: query.from } });
    if (query.to) and.push({ createdAt: { lt: query.to } });
    const where: Prisma.AuditLogWhereInput = and.length ? { AND: and } : {};
    return paginate(
      query,
      (args) =>
        prisma.auditLog.findMany({
          where,
          orderBy: [{ createdAt: query.order }, { id: query.order }],
          select: { id: true, action: true, entityType: true, entityId: true, before: true, after: true, ip: true, createdAt: true, actor: { select: { id: true, name: true } } },
          ...args,
        }),
      () => prisma.auditLog.count({ where }),
      (row) => ({
        id: row.id,
        actor: row.actor ? { id: row.actor.id, name: row.actor.name } : null,
        action: row.action,
        entityType: row.entityType,
        entityId: row.entityId,
        before: row.before,
        after: row.after,
        ip: row.ip,
        createdAt: row.createdAt.toISOString(),
      }),
    );
  });
};
