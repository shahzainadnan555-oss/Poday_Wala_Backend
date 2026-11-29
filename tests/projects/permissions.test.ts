/**
 * Authorization (single-vendor): customer routes are role AND ownership checked (no IDOR, 404 for other
 * customers' records), phone verification, media ownership; staff routes need PROJECTS, and a FIELD_TEAM
 * login works only on jobs assigned to it.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { buildTestApp, createUser, resetDb } from '../helpers';
import { accept, Api, customerWithAddress, houseTeam, payViaRegistry, projectBody, quotationBody, submittedProject, uploadMedia } from './helpers';

describe('projects authorization', () => {
  let app: FastifyInstance;
  let api: Api;
  let owner: User;
  let stranger: User;
  let staff: User;
  let crew: User;
  let otherCrew: User;
  let projectId: string;
  let quotationId: string;
  let bookingId: string;
  let conversationId: string;

  beforeAll(async () => {
    await resetDb();
    app = await buildTestApp();
    api = new Api(app);
    owner = (await customerWithAddress()).user;
    stranger = (await customerWithAddress()).user;
    staff = (await houseTeam()).user;
    crew = await createUser({ roles: ['ADMIN'], adminPermissions: ['FIELD_TEAM'] });
    otherCrew = await createUser({ roles: ['ADMIN'], adminPermissions: ['FIELD_TEAM'] });
    projectId = (await submittedProject(api, owner)).id;
    quotationId = (await api.ok<{ id: string }>(staff, 'POST', `/api/v1/admin/projects/${projectId}/quotation`, quotationBody(), 201)).id;
    conversationId = (await api.ok<{ id: string }>(owner, 'POST', '/api/v1/conversations', { projectId }, 201)).id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('requires authentication and the right role; the professional APIs are gone', async () => {
    expect((await api.call(null, 'GET', '/api/v1/projects')).statusCode).toBe(401);
    expect((await api.call(null, 'GET', '/api/v1/admin/projects')).statusCode).toBe(401);
    const legacySeller = await createUser({ roles: ['SUPPLIER'], phoneVerified: true });
    expect((await api.call(legacySeller, 'GET', '/api/v1/projects')).statusCode).toBe(403);
    expect((await api.call(owner, 'GET', '/api/v1/admin/projects')).statusCode).toBe(403);
    expect((await api.call(owner, 'GET', '/api/v1/pro/leads')).statusCode).toBe(404);
    expect((await api.call(owner, 'GET', '/api/v1/pro/jobs')).statusCode).toBe(404);
  });

  it('hides other customers’ projects, quotations, bookings and conversations (404)', async () => {
    for (const [method, url, body] of [
      ['GET', `/api/v1/projects/${projectId}`, undefined],
      ['PATCH', `/api/v1/projects/${projectId}`, { title: 'Hacked' }],
      ['POST', `/api/v1/projects/${projectId}/cancel`, { reason: 'Not mine' }],
      ['GET', `/api/v1/projects/${projectId}/quotations`, undefined],
      ['GET', `/api/v1/quotations/${quotationId}`, undefined],
      ['POST', `/api/v1/quotations/${quotationId}/accept`, {}],
      ['POST', `/api/v1/quotations/${quotationId}/reject`, { reason: 'Not mine' }],
      ['GET', `/api/v1/conversations/${conversationId}`, undefined],
      ['GET', `/api/v1/conversations/${conversationId}/messages`, undefined],
      ['POST', `/api/v1/conversations/${conversationId}/messages`, { body: 'hello' }],
      ['POST', '/api/v1/conversations', { projectId }],
    ] as const) {
      const response = await api.call(stranger, method, url, body);
      expect(response.statusCode, `${method} ${url}`).toBe(404);
    }
    expect((await api.ok<{ items: unknown[] }>(stranger, 'GET', '/api/v1/projects')).items).toHaveLength(0);
    expect((await api.ok<{ items: unknown[] }>(stranger, 'GET', '/api/v1/conversations')).items).toHaveLength(0);
    // Staff can read the quotation only through the admin API, not the customer route.
    expect((await api.call(staff, 'GET', `/api/v1/quotations/${quotationId}`)).statusCode).toBe(404);
    expect((await api.call(staff, 'GET', `/api/v1/admin/quotations/${quotationId}`)).statusCode).toBe(200);
  });

  it('requires a verified phone to submit a project or accept a quotation', async () => {
    const unverified = (await customerWithAddress({ phoneVerified: false })).user;
    const create = await api.call(unverified, 'POST', '/api/v1/projects', await projectBody({ submit: true }));
    expect(create.statusCode).toBe(403);
    expect(create.json()).toMatchObject({ error: { code: 'PHONE_VERIFICATION_REQUIRED' } });
    const draft = await api.ok<{ project: { id: string } }>(unverified, 'POST', '/api/v1/projects', await projectBody(), 201);
    const submit = await api.call(unverified, 'POST', `/api/v1/projects/${draft.project.id}/submit`, {});
    expect(submit.json()).toMatchObject({ error: { code: 'PHONE_VERIFICATION_REQUIRED' } });
    // Drafts are private to the customer: staff do not see them.
    expect((await api.call(staff, 'GET', `/api/v1/admin/projects/${draft.project.id}`)).statusCode).toBe(404);
  });

  it('refuses media owned by someone else', async () => {
    const strangerPhoto = await uploadMedia(app, stranger, 'PROJECT_PHOTO');
    expect((await api.call(owner, 'POST', '/api/v1/projects', await projectBody({ photoMediaIds: [strangerPhoto] }))).statusCode).toBe(400);
    const strangerChat = await uploadMedia(app, stranger, 'CHAT_ATTACHMENT');
    expect((await api.call(owner, 'POST', `/api/v1/conversations/${conversationId}/messages`, { body: 'see photo', attachmentMediaIds: [strangerChat] })).statusCode).toBe(400);
  });

  it('shows staff the full address and contact; the customer cannot act on someone else’s booking', async () => {
    const { booking } = await accept(api, owner, quotationId);
    bookingId = booking.id;
    const job = await api.ok<{ addressVisible: boolean; project: { addressText: string | null }; customer: { phone: string | null } }>(staff, 'GET', `/api/v1/admin/bookings/${bookingId}`);
    expect(job).toMatchObject({ addressVisible: true, project: { addressText: 'House 12, Street 4, F-7/2, Islamabad' }, customer: { phone: owner.phone } });
    expect((await api.call(stranger, 'GET', `/api/v1/bookings/${bookingId}`)).statusCode).toBe(404);
    expect((await api.call(stranger, 'POST', `/api/v1/bookings/${bookingId}/cancel`, { reason: 'x' })).statusCode).toBe(404);
    await expect(payViaRegistry('BOOKING', bookingId, stranger.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await payViaRegistry('BOOKING', bookingId, owner.id);
  });

  it('lets a FIELD_TEAM login act only on jobs it is assigned to', async () => {
    const member = await prisma.teamMember.create({ data: { name: 'Crew One', userId: crew.id } });
    await prisma.teamMember.create({ data: { name: 'Crew Two', userId: otherCrew.id } });
    expect((await api.call(crew, 'POST', `/api/v1/admin/bookings/${bookingId}/start`, {})).json()).toMatchObject({ error: { code: 'FORBIDDEN', details: { reason: 'NOT_ASSIGNED' } } });
    await api.ok(staff, 'PUT', `/api/v1/admin/bookings/${bookingId}/team`, { leadTeamMemberId: member.id, memberIds: [] });
    expect((await api.call(otherCrew, 'POST', `/api/v1/admin/bookings/${bookingId}/start`, {})).statusCode).toBe(403);
    expect((await api.call(owner, 'POST', `/api/v1/admin/bookings/${bookingId}/start`, {})).statusCode).toBe(403);
    const started = await api.ok<{ status: string }>(crew, 'POST', `/api/v1/admin/bookings/${bookingId}/start`, {});
    expect(started.status).toBe('IN_PROGRESS');
    // Office routes stay closed to crew logins.
    for (const url of ['/api/v1/admin/projects', '/api/v1/admin/bookings', '/api/v1/admin/calendar', '/api/v1/admin/team', '/api/v1/admin/orders', '/api/v1/admin/dashboard', `/api/v1/admin/notes?entityType=Booking&entityId=${bookingId}`]) {
      expect((await api.call(crew, 'GET', url)).statusCode, url).toBe(403);
    }
  });
});
