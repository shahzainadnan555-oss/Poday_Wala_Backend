/**
 * Projects - authorization helpers (role AND ownership; ARCHITECTURE.md §2 rule 3). OWNER: PROJECTS.
 *
 * Resources the caller may not see answer 404 (never 403) so ids cannot be probed.
 */
import { prisma, type Db } from '../../lib/db';
import { notFound } from '../../lib/errors';

/** A project owned by `customerId`, or 404. */
export async function requireCustomerProject(projectId: string, customerId: string, db: Db = prisma) {
  const project = await db.project.findFirst({ where: { id: projectId, customerId } });
  if (!project) throw notFound('Project not found.');
  return project;
}

/** A booking where `customerId` is the customer, or 404. */
export async function requireCustomerBooking(bookingId: string, customerId: string, db: Db = prisma) {
  const booking = await db.booking.findFirst({ where: { id: bookingId, customerId } });
  if (!booking) throw notFound('Booking not found.');
  return booking;
}

/** A booking where `professionalId` is the professional, or 404. */
export async function requireProfessionalBooking(bookingId: string, professionalId: string, db: Db = prisma) {
  const booking = await db.booking.findFirst({ where: { id: bookingId, professionalId } });
  if (!booking) throw notFound('Job not found.');
  return booking;
}
