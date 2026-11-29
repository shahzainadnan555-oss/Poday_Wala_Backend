/**
 * Projects - status transitions and row locks. OWNER: PROJECTS.
 *
 * Every project status change goes through {@link transitionProject}, which records a
 * ProjectStatusEvent (ARCHITECTURE.md §4). Transitions are conditional updates (`status = <current>`),
 * so concurrent requests can never move a row twice; callers that read-then-write lock rows first.
 *
 * Lock order (deadlock-free): Project row first, then Booking row.
 */
import { Prisma, type BookingStatus, type ProjectStatus, type Tx } from '../../lib/db';
import { conflict } from '../../lib/errors';

/** `SELECT … FOR UPDATE` on a project row (no-op when it does not exist). */
export async function lockProjectRow(tx: Tx, projectId: string): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "Project" WHERE id = ${projectId}::uuid FOR UPDATE`);
}

/** `SELECT … FOR UPDATE` on a booking row (lock its project first). */
export async function lockBookingRow(tx: Tx, bookingId: string): Promise<void> {
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "Booking" WHERE id = ${bookingId}::uuid FOR UPDATE`);
}

/** Input of {@link transitionProject}. */
export interface ProjectTransition {
  projectId: string;
  /** Allowed current statuses. */
  from: readonly ProjectStatus[];
  to: ProjectStatus;
  actorUserId: string | null;
  note?: string | null;
  /** Extra columns written together with the status. */
  data?: Prisma.ProjectUpdateManyMutationInput;
}

/**
 * Moves a project to `to` when its current status is one of `from` and records the event.
 * Returns the previous status, or null when the project was not in an allowed status.
 */
export async function transitionProject(tx: Tx, input: ProjectTransition): Promise<ProjectStatus | null> {
  const current = await tx.project.findUnique({ where: { id: input.projectId }, select: { status: true } });
  if (!current || !input.from.includes(current.status)) return null;
  const updated = await tx.project.updateMany({
    where: { id: input.projectId, status: current.status },
    data: { ...input.data, status: input.to },
  });
  if (updated.count !== 1) return null;
  await tx.projectStatusEvent.create({
    data: {
      projectId: input.projectId,
      fromStatus: current.status,
      toStatus: input.to,
      actorUserId: input.actorUserId,
      note: input.note ? input.note.slice(0, 1000) : null,
    },
  });
  return current.status;
}

/** Like {@link transitionProject} but throws 409 CONFLICT with `message` when the move is not allowed. */
export async function requireProjectTransition(tx: Tx, input: ProjectTransition, message: string): Promise<ProjectStatus> {
  const previous = await transitionProject(tx, input);
  if (previous === null) throw conflict(message);
  return previous;
}

/** Records a timeline note without a status change (e.g. "Professional invited"). */
export async function recordProjectNote(tx: Tx, projectId: string, status: ProjectStatus, actorUserId: string | null, note: string): Promise<void> {
  await tx.projectStatusEvent.create({
    data: { projectId, fromStatus: status, toStatus: status, actorUserId, note: note.slice(0, 1000) },
  });
}

/** Input of {@link transitionBooking}. */
export interface BookingTransition {
  bookingId: string;
  from: readonly BookingStatus[];
  to: BookingStatus;
  data?: Prisma.BookingUpdateManyMutationInput;
}

/** Moves a booking to `to` when its current status is one of `from`. Returns the previous status or null. */
export async function transitionBooking(tx: Tx, input: BookingTransition): Promise<BookingStatus | null> {
  const current = await tx.booking.findUnique({ where: { id: input.bookingId }, select: { status: true } });
  if (!current || !input.from.includes(current.status)) return null;
  const updated = await tx.booking.updateMany({
    where: { id: input.bookingId, status: current.status },
    data: { ...input.data, status: input.to },
  });
  return updated.count === 1 ? current.status : null;
}

/** Like {@link transitionBooking} but throws 409 CONFLICT with `message`. */
export async function requireBookingTransition(tx: Tx, input: BookingTransition, message: string): Promise<BookingStatus> {
  const previous = await transitionBooking(tx, input);
  if (previous === null) throw conflict(message);
  return previous;
}
