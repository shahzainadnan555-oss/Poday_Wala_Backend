/**
 * Projects - the Poday Wala house team (single-vendor). OWNER: WS2.
 *
 * Every service request is routed to the hidden house team profile (src/lib/house.ts): one ProjectInvite per
 * project ("Poday Wala team"), one quotation per project, and the booking's professionalId is the house team.
 * Staff (ADMIN users) act on it; crews are TeamMember rows linked to bookings through JobAssignment.
 *
 * FIELD_TEAM rule (docs/SINGLE_VENDOR_PLAN.md §1.1, §3.2): a staff user with PROJECTS (or SUPER_ADMIN) may work
 * on every house job; a FIELD_TEAM-only user only on bookings with a JobAssignment of their TeamMember.
 */
import { hasAdminPermission, type AuthUser } from '../../lib/auth/guards';
import { prisma, type Db, type Tx } from '../../lib/db';
import { AppError, forbidden, notFound } from '../../lib/errors';
import { getHouse } from '../../lib/house';

/** The invite's matchedReason for the house team. */
export const HOUSE_INVITE_REASON = 'Poday Wala team';

/**
 * Routes a submitted project to the house team: upserts its ProjectInvite (INVITED, "Poday Wala team").
 * Idempotent; an invite that already QUOTED keeps its status. Call inside the project's transaction.
 */
export async function inviteHouseTeam(tx: Tx, projectId: string, now = new Date()): Promise<{ inviteId: string; created: boolean }> {
  const house = await getHouse(tx);
  const existing = await tx.projectInvite.findUnique({ where: { projectId_professionalId: { projectId, professionalId: house.teamProfileId } } });
  if (existing) {
    if (existing.status === 'EXPIRED' || existing.status === 'DECLINED') {
      await tx.projectInvite.update({ where: { id: existing.id }, data: { status: 'INVITED', respondedAt: null, notifiedAt: now, matchedReason: HOUSE_INVITE_REASON } });
    }
    return { inviteId: existing.id, created: false };
  }
  const invite = await tx.projectInvite.create({
    data: { projectId, professionalId: house.teamProfileId, status: 'INVITED', matchedReason: HOUSE_INVITE_REASON, notifiedAt: now },
    select: { id: true },
  });
  return { inviteId: invite.id, created: true };
}

/** The acting staff member (from `authUser(req)`). */
export type StaffActor = Pick<AuthUser, 'id' | 'roles' | 'adminPermissions'>;

/** True when the staff member manages every house job (PROJECTS or SUPER_ADMIN). */
export function managesAllJobs(actor: Pick<AuthUser, 'roles' | 'adminPermissions'>): boolean {
  return hasAdminPermission(actor, 'PROJECTS');
}

/** TeamMember ids linked to a staff login (active only). */
export async function teamMemberIdsOf(userId: string, db: Db = prisma): Promise<string[]> {
  const rows = await db.teamMember.findMany({ where: { userId, active: true }, select: { id: true } });
  return rows.map((r) => r.id);
}

/** True when the staff login is assigned (through its TeamMember) to the booking. */
export async function isAssignedToBooking(userId: string, bookingId: string, db: Db = prisma): Promise<boolean> {
  const count = await db.jobAssignment.count({ where: { bookingId, teamMember: { userId, active: true } } });
  return count > 0;
}

/**
 * Throws unless `actor` may work on the house booking: 404 when it is not a house booking; PROJECTS passes;
 * FIELD_TEAM passes only when assigned (403 NOT_ASSIGNED otherwise); anything else 403.
 */
export async function assertCanWorkOnBooking(actor: StaffActor, bookingId: string, db: Db = prisma): Promise<{ projectId: string }> {
  const house = await getHouse();
  const booking = await db.booking.findFirst({ where: { id: bookingId, professionalId: house.teamProfileId }, select: { projectId: true } });
  if (!booking) throw notFound('Job not found.');
  if (managesAllJobs(actor)) return booking;
  if (actor.roles.includes('ADMIN') && actor.adminPermissions.includes('FIELD_TEAM')) {
    if (await isAssignedToBooking(actor.id, bookingId, db)) return booking;
    throw new AppError('FORBIDDEN', 'This job is not assigned to you.', { statusCode: 403, details: { reason: 'NOT_ASSIGNED' } });
  }
  throw forbidden("You don't have permission to do that.", { requiredPermissions: ['PROJECTS', 'FIELD_TEAM'] });
}

/** Team of one booking (lead first). */
export interface JobTeamDTO {
  lead: TeamMemberRefDTO | null;
  members: TeamMemberRefDTO[];
}

/** Compact team member reference. */
export interface TeamMemberRefDTO {
  id: string;
  name: string;
  firstName: string;
  roleTitle: string | null;
  phone: string | null;
  isLead: boolean;
  userId: string | null;
  active: boolean;
}

/** Prisma include for a booking's assignments. */
export const assignmentInclude = {
  teamMember: { select: { id: true, name: true, roleTitle: true, phone: true, userId: true, active: true } },
} as const;

type AssignmentRow = { isLead: boolean; teamMember: { id: string; name: string; roleTitle: string | null; phone: string | null; userId: string | null; active: boolean } };

/** First word of a name ("Imran Khan" → "Imran"). */
export function firstWord(name: string): string {
  return name.trim().split(/\s+/)[0] ?? name;
}

/** Maps assignment rows to {@link JobTeamDTO} (lead first, then by name). */
export function toJobTeam(rows: readonly AssignmentRow[], options: { showPhones?: boolean } = {}): JobTeamDTO {
  const members = [...rows]
    .sort((a, b) => Number(b.isLead) - Number(a.isLead) || a.teamMember.name.localeCompare(b.teamMember.name))
    .map((a) => ({
      id: a.teamMember.id,
      name: a.teamMember.name,
      firstName: firstWord(a.teamMember.name),
      roleTitle: a.teamMember.roleTitle,
      phone: options.showPhones === false ? null : a.teamMember.phone,
      isLead: a.isLead,
      userId: a.teamMember.userId,
      active: a.teamMember.active,
    }));
  return { lead: members.find((m) => m.isLead) ?? null, members };
}

/** Loads a booking's team. */
export async function loadJobTeam(bookingId: string, db: Db = prisma): Promise<JobTeamDTO> {
  const rows = await db.jobAssignment.findMany({ where: { bookingId }, include: assignmentInclude });
  return toJobTeam(rows);
}
