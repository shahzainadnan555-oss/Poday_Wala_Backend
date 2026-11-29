/**
 * Admin - jobs (house bookings): schedule, team, start, progress, milestones, complete, stop recurring,
 * calendar and "my jobs". OWNER: WS2. Contract: docs/api/admin.md §8.
 *
 * Permissions: PROJECTS manages every job. A FIELD_TEAM user (crew login linked to a TeamMember) may only start,
 * post progress, submit milestones and complete jobs they are assigned to (projects/house-team.ts
 * assertCanWorkOnBooking → 403 NOT_ASSIGNED otherwise), and list them with GET /my-jobs.
 * Every action returns the staff job detail (admin/operations.ts bookingDetail).
 */
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { authUser, hasAdminPermission } from '../../lib/auth/guards';
import { prisma, BookingStatus } from '../../lib/db';
import { badRequest, notFound } from '../../lib/errors';
import { getHouse } from '../../lib/house';
import { idParamsSchema, pageQuerySchema, parseBody, parseParams, parseQuery, zId } from '../../lib/http';
import {
  completeHouseJob,
  houseCalendar,
  listMyHouseJobs,
  postHouseProgress,
  scheduleHouseJob,
  startHouseJob,
  stopHouseRecurring,
  submitHouseMilestone,
} from '../projects/bookings.service';
import { firstWord, teamMemberIdsOf } from '../projects/house-team';
import { sendNotice } from '../projects/notifications';
import { completeJobSchema, jobMilestoneParamsSchema, progressSchema, scheduleSchema, submitMilestoneSchema, zDateInput, zEnumCsv } from '../projects/schemas';
import { lockBookingRow, lockProjectRow, recordProjectNote } from '../projects/status';
import { adminAudit, adminGuard } from './common';
import { bookingDetail } from './operations';

const TX = { timeout: 20_000, maxWait: 10_000 } as const;

const teamBody = z
  .object({ leadTeamMemberId: zId, memberIds: z.array(zId).max(30).default([]) })
  .transform((v) => ({ leadTeamMemberId: v.leadTeamMemberId, memberIds: [...new Set(v.memberIds.filter((id) => id !== v.leadTeamMemberId))] }));

async function detailFor(req: FastifyRequest, bookingId: string) {
  return bookingDetail(bookingId, { canManage: hasAdminPermission(authUser(req), 'PROJECTS') });
}

/** PUT /bookings/:id/team - replaces the JobAssignment rows (one lead). */
async function assignTeam(req: FastifyRequest, bookingId: string, input: { leadTeamMemberId: string; memberIds: string[] }) {
  const me = authUser(req);
  const house = await getHouse();
  const head = await prisma.booking.findFirst({ where: { id: bookingId, professionalId: house.teamProfileId }, select: { projectId: true } });
  if (!head) throw notFound('Job not found.');
  const wanted = [input.leadTeamMemberId, ...input.memberIds];
  const members = await prisma.teamMember.findMany({ where: { id: { in: wanted } }, select: { id: true, name: true, active: true, userId: true } });
  const missing = wanted.filter((id) => !members.some((m) => m.id === id && m.active));
  if (missing.length) {
    throw badRequest('Choose active team members.', { fields: { [missing.includes(input.leadTeamMemberId) ? 'leadTeamMemberId' : 'memberIds']: 'Unknown or inactive team member.' } });
  }
  const outcome = await prisma.$transaction(async (tx) => {
    await lockProjectRow(tx, head.projectId);
    await lockBookingRow(tx, bookingId);
    const booking = await tx.booking.findUniqueOrThrow({
      where: { id: bookingId },
      select: { id: true, ref: true, status: true, customerId: true, projectId: true, project: { select: { title: true, status: true } }, assignments: { select: { teamMemberId: true, isLead: true } } },
    });
    if (['CANCELLED', 'REFUND_PENDING', 'REFUNDED', 'COMPLETED'].includes(booking.status)) {
      throw badRequest('The team of a closed job cannot change.', { reason: 'JOB_CLOSED' });
    }
    const before = booking.assignments;
    await tx.jobAssignment.deleteMany({ where: { bookingId, teamMemberId: { notIn: wanted } } });
    for (const id of wanted) {
      const isLead = id === input.leadTeamMemberId;
      await tx.jobAssignment.upsert({
        where: { bookingId_teamMemberId: { bookingId, teamMemberId: id } },
        create: { bookingId, teamMemberId: id, isLead, assignedByUserId: me.id },
        update: { isLead },
      });
    }
    const lead = members.find((m) => m.id === input.leadTeamMemberId);
    const leadChanged = !before.some((a) => a.isLead && a.teamMemberId === input.leadTeamMemberId);
    await recordProjectNote(tx, booking.projectId, booking.project.status, me.id, `Team assigned: ${lead?.name ?? 'crew lead'}${input.memberIds.length ? ` + ${input.memberIds.length} more` : ''}.`);
    await adminAudit(req, { action: 'admin.booking.team', entityType: 'Booking', entityId: bookingId, before: { assignments: before }, after: { leadTeamMemberId: input.leadTeamMemberId, memberIds: input.memberIds } }, tx);
    const newlyAssigned = members.filter((m) => !before.some((a) => a.teamMemberId === m.id));
    return { booking, lead, leadChanged, newlyAssigned };
  }, TX);
  if (outcome.leadChanged && outcome.lead) {
    await sendNotice(outcome.booking.customerId, {
      type: 'TEAM_ASSIGNED',
      title: 'Your team is assigned',
      body: `Your team lead for "${outcome.booking.project.title}" is ${firstWord(outcome.lead.name)}.`,
      route: `/booking/${bookingId}`,
      data: { bookingId },
    });
  }
  const crewLogins = outcome.newlyAssigned.map((m) => m.userId).filter((id): id is string => Boolean(id) && id !== me.id);
  for (const userId of crewLogins) {
    await sendNotice(userId, {
      type: 'JOB_ASSIGNED',
      title: 'New job assigned to you',
      body: `${outcome.booking.ref}: "${outcome.booking.project.title}".`,
      route: `/admin/jobs/${bookingId}`,
      data: { bookingId, projectId: outcome.booking.projectId },
    });
  }
  return detailFor(req, bookingId);
}

export const adminJobRoutes: FastifyPluginAsync = async (app) => {
  const PROJECTS = adminGuard('PROJECTS');
  const WORK = adminGuard('PROJECTS', 'FIELD_TEAM');

  app.post('/bookings/:id/schedule', { preHandler: PROJECTS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(scheduleSchema, req);
    const before = await prisma.booking.findUnique({ where: { id }, select: { status: true, scheduledStart: true, scheduledEnd: true } });
    await scheduleHouseJob(authUser(req), id, body);
    await adminAudit(req, { action: 'admin.booking.schedule', entityType: 'Booking', entityId: id, before, after: body });
    return detailFor(req, id);
  });

  app.put('/bookings/:id/team', { preHandler: PROJECTS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    return assignTeam(req, id, parseBody(teamBody, req));
  });

  app.post('/bookings/:id/start', { preHandler: WORK }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const before = await prisma.booking.findUnique({ where: { id }, select: { status: true } });
    await startHouseJob(authUser(req), id);
    await adminAudit(req, { action: 'admin.booking.start', entityType: 'Booking', entityId: id, before, after: { status: 'IN_PROGRESS' } });
    return detailFor(req, id);
  });

  app.post('/bookings/:id/progress', { preHandler: WORK }, async (req, reply) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(progressSchema, req);
    await postHouseProgress(authUser(req), id, body);
    await adminAudit(req, { action: 'admin.booking.progress', entityType: 'Booking', entityId: id, after: { title: body.title, percentComplete: body.percentComplete ?? null, photos: body.photoMediaIds.length } });
    return reply.code(201).send(await detailFor(req, id));
  });

  app.post('/bookings/:id/milestones/:milestoneId/submit', { preHandler: WORK }, async (req) => {
    const { id, milestoneId } = parseParams(jobMilestoneParamsSchema, req);
    const { note } = parseBody(submitMilestoneSchema, req);
    await submitHouseMilestone(authUser(req), id, milestoneId, note);
    await adminAudit(req, { action: 'admin.booking.milestone_submit', entityType: 'Booking', entityId: id, after: { milestoneId, note: note ?? null } });
    return detailFor(req, id);
  });

  app.post('/bookings/:id/complete', { preHandler: WORK }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(completeJobSchema, req);
    const before = await prisma.booking.findUnique({ where: { id }, select: { status: true } });
    await completeHouseJob(authUser(req), id, body);
    await adminAudit(req, { action: 'admin.booking.complete', entityType: 'Booking', entityId: id, before, after: { status: 'AWAITING_CUSTOMER_APPROVAL', photos: body.photoMediaIds.length } });
    return detailFor(req, id);
  });

  app.post('/bookings/:id/stop-recurring', { preHandler: PROJECTS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { reason } = parseBody(z.object({ reason: z.string().trim().max(1000).optional() }), req);
    await stopHouseRecurring(authUser(req), id);
    await adminAudit(req, { action: 'admin.booking.stop_recurring', entityType: 'Booking', entityId: id, after: { reason: reason ?? null } });
    return detailFor(req, id);
  });

  app.get('/calendar', { preHandler: PROJECTS }, async (req) => {
    const query = parseQuery(z.object({ from: zDateInput.optional(), to: zDateInput.optional(), teamMemberId: zId.optional() }), req);
    return houseCalendar(query);
  });

  app.get('/my-jobs', { preHandler: WORK }, async (req) => {
    const query = parseQuery(pageQuerySchema.extend({ status: zEnumCsv(BookingStatus).optional() }), req);
    const me = authUser(req);
    const memberIds = await teamMemberIdsOf(me.id);
    const page = await listMyHouseJobs(me.id, query);
    return { ...page, linkedTeamMember: memberIds.length > 0 };
  });
};

