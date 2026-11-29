/**
 * Administration - shared helpers. OWNER: ADMIN.
 *
 * - Guards: every admin route uses {@link adminGuard} (ADMIN role + at least one of the listed permissions;
 *   SUPER_ADMIN passes every check). Roles/permissions are re-read from the database on every request.
 * - Lists: {@link listQuery} builds a validated `page`/`pageSize`/`q`/`sort`/`order` schema; {@link orderBy}
 *   turns the sort into a Prisma orderBy with a stable id tie-breaker.
 * - Audit: {@link adminAudit} writes the AuditLog row (before/after sanitised) - every mutation calls it, inside
 *   the mutation's transaction where there is one.
 */
import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import { z } from 'zod';

import { audit } from '../../lib/audit';
import { authUser, hasAdminPermission, requireAdmin, type AuthUser } from '../../lib/auth/guards';
import { prisma, type AdminPermission, type Db } from '../../lib/db';
import { badRequest, forbidden } from '../../lib/errors';
import { pageQuerySchema, zDateTime } from '../../lib/http';
import { maskPhone } from '../../lib/phone';

/**
 * ADMIN role + at least one of `permissions` (none = any admin). SUPER_ADMIN passes every check.
 * 403 FORBIDDEN `{ requiredPermissions }` otherwise (401 without a session).
 */
export function adminGuard(...permissions: AdminPermission[]): preHandlerAsyncHookHandler {
  if (permissions.length <= 1) return requireAdmin(permissions[0]);
  const anyOf = requireAdmin();
  return async function requireAnyAdminPermission(req, reply) {
    await anyOf.call(this, req, reply);
    const me = authUser(req);
    if (!permissions.some((permission) => hasAdminPermission(me, permission))) {
      throw forbidden("You don't have permission to do that.", { requiredPermissions: permissions });
    }
  };
}

/**
 * True when the admin holds no office permission at all - only FIELD_TEAM (or nothing). Such a crew login may
 * call only the assigned-job routes (docs/api/admin.md §0 "FIELD_TEAM").
 */
export function isFieldTeamOnly(user: Pick<AuthUser, 'adminPermissions'>): boolean {
  return !user.adminPermissions.some((permission) => permission !== 'FIELD_TEAM' && permission !== 'VERIFICATION');
}

/**
 * Any admin with at least one office permission (everything except FIELD_TEAM / unused VERIFICATION).
 * Use instead of adminGuard() for "any staff" routes (dashboard, notes) so crew-only logins get 403.
 */
export function officeGuard(): preHandlerAsyncHookHandler {
  const anyAdmin = requireAdmin();
  return async function requireOfficeStaff(req, reply) {
    await anyAdmin.call(this, req, reply);
    if (isFieldTeamOnly(authUser(req))) throw forbidden("You don't have permission to do that.", { reason: 'FIELD_TEAM_ONLY' });
  };
}

/** True when the signed-in admin is a SUPER_ADMIN. */
export function isSuperAdmin(req: FastifyRequest): boolean {
  return authUser(req).adminPermissions.includes('SUPER_ADMIN');
}

/** Sort order query value. */
export const zOrder = z.enum(['asc', 'desc']).default('desc');

/**
 * Standard admin list query: `page`, `pageSize` (≤ 100), `q` (trimmed, ≤ 100 chars), `sort` (one of
 * `sortFields`, default the first) and `order` (asc|desc, default desc).
 */
export function listQuery<const F extends readonly [string, ...string[]]>(sortFields: F) {
  return pageQuerySchema.extend({
    q: z
      .string()
      .trim()
      .max(100)
      .optional()
      .transform((value) => (value ? value : undefined)),
    sort: z.enum(sortFields).default(sortFields[0] as F[number]),
    order: zOrder,
  });
}

/** Prisma orderBy for a sort field + direction with an `id` tie-breaker (stable pages). */
export function orderBy<F extends string>(sort: F, order: 'asc' | 'desc'): Array<Record<string, 'asc' | 'desc'>> {
  return sort === 'id' ? [{ id: order }] : [{ [sort]: order }, { id: order }];
}

/** Case-insensitive "contains" filter value. */
export function contains(q: string): { contains: string; mode: 'insensitive' } {
  return { contains: q, mode: 'insensitive' };
}

/** True when `q` looks like a UUID (search by id). */
export function isUuid(q: string | undefined): q is string {
  return typeof q === 'string' && z.uuid().safeParse(q).success;
}

/** `from` / `to` date range query (ISO-8601 with offset). `to` must be after `from`; max span 400 days. */
export const dateRangeShape = { from: zDateTime.optional(), to: zDateTime.optional() };
/** {@link dateRangeShape} as a schema with the order check. */
export const dateRangeQuery = z
  .object(dateRangeShape)
  .refine((value) => !value.from || !value.to || value.from < value.to, { message: 'The end must be after the start.', path: ['to'] });

/** Resolves an optional range (default: the last `defaultDays` days up to now). */
export function resolveRange(range: { from?: Date | undefined; to?: Date | undefined }, defaultDays = 30, maxDays = 400): { from: Date; to: Date } {
  const to = range.to ?? new Date();
  const from = range.from ?? new Date(to.getTime() - defaultDays * 24 * 3_600_000);
  if (!(from < to)) throw badRequest('The end must be after the start.', { fields: { to: 'Must be after the start.' } });
  if (to.getTime() - from.getTime() > maxDays * 24 * 3_600_000) {
    throw badRequest(`Choose a range of at most ${maxDays} days.`, { fields: { from: `At most ${maxDays} days.` } });
  }
  return { from, to };
}

/** Writes an admin AuditLog row (pass the transaction client to include it in the unit of work). */
export async function adminAudit(
  req: FastifyRequest,
  input: { action: string; entityType: string; entityId?: string | null; before?: unknown; after?: unknown },
  db: Db = prisma,
): Promise<void> {
  await audit({ actorUserId: authUser(req).id, req, ...input }, db);
}

/** Compact user reference used across admin DTOs (masked phone, no secrets). */
export interface AdminUserRefDTO {
  id: string;
  name: string | null;
  email: string | null;
  phoneMasked: string | null;
  status: string;
}

/** Prisma select for {@link toUserRef}. */
export const userRefSelect = { id: true, name: true, email: true, phone: true, status: true } as const;

/** Maps a user row to {@link AdminUserRefDTO}. */
export function toUserRef(user: { id: string; name: string | null; email: string | null; phone: string | null; status: string } | null | undefined): AdminUserRefDTO | null {
  if (!user) return null;
  return { id: user.id, name: user.name, email: user.email, phoneMasked: user.phone ? maskPhone(user.phone) : null, status: user.status };
}

/** ISO string or null. */
export function iso(date: Date | null | undefined): string | null {
  return date ? date.toISOString() : null;
}

/** Reorder body: the full ordered list of ids of one collection. */
export const reorderBody = z.object({ ids: z.array(z.uuid()).min(1).max(500) }).refine((v) => new Set(v.ids).size === v.ids.length, { message: 'Ids must be unique.', path: ['ids'] });

/** Reason body (required, 3-1000 chars). */
export const reasonBody = z.object({ reason: z.string().trim().min(3, 'Please give a short reason.').max(1000) });

/** Optional `{ note }` body. */
export const optionalNoteBody = z.object({
  note: z
    .string()
    .trim()
    .max(1000)
    .optional()
    .transform((v) => (v ? v : undefined)),
});

/** Maps a Prisma foreign-key / restrict violation (P2003 / P2014) to a friendly 409. */
export function isForeignKeyViolation(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === 'P2003' || code === 'P2014';
}
