/**
 * Project chat with the Poday Wala team: the customer opens it without a professional id, staff reply as
 * themselves through /api/v1/admin/conversations (the customer sees "Poday Wala · <first name>"), private
 * attachments, cursors, unread/read on both sides, the off-platform payment safety notice (no contact-sharing
 * flag any more) and FIELD_TEAM visibility.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { detectSafetyFlag } from '../../src/modules/projects/conversations.service';
import { buildTestApp, createUser, resetDb } from '../helpers';
import { Api, customerWithAddress, houseTeam, noticesOf, submittedProject, uploadMedia } from './helpers';

type Conversation = { id: string; canSend: boolean; unreadCount: number; myRole: string; team: { name: string }; lastMessage: { preview: string; senderIsMe: boolean; senderLabel: string } | null; safetyReminder: string };
type Message = { id: string; body: string; isMine: boolean; senderLabel: string; senderIsStaff: boolean; safety: { flag: string; notice: string } | null; attachments: Array<{ url: string }>; readAt: string | null };

describe('project conversations (customer ↔ Poday Wala team)', () => {
  let app: FastifyInstance;
  let api: Api;
  let customer: User;
  let staff: User;
  let crew: User;
  let projectId: string;
  let conversationId: string;

  beforeAll(async () => {
    await resetDb();
    app = await buildTestApp();
    api = new Api(app);
    customer = (await customerWithAddress()).user;
    staff = (await houseTeam({ name: 'Ayesha Malik' })).user;
    crew = await createUser({ roles: ['ADMIN'], adminPermissions: ['FIELD_TEAM'], name: 'Imran Khan' });
    projectId = (await submittedProject(api, customer)).id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('detects off-platform payment requests only', () => {
    expect(detectSafetyFlag('Please pay me cash when I arrive')).toBe('OFF_PLATFORM_PAYMENT');
    expect(detectSafetyFlag('Advance naqd de dein')).toBe('OFF_PLATFORM_PAYMENT');
    expect(detectSafetyFlag('Send the money to my JazzCash number')).toBe('OFF_PLATFORM_PAYMENT');
    expect(detectSafetyFlag('Can we do this outside the app?')).toBe('OFF_PLATFORM_PAYMENT');
    expect(detectSafetyFlag('Call me on 0300-1234567')).toBeNull();
    expect(detectSafetyFlag('Can you start on Monday?')).toBeNull();
  });

  it('lets the customer open the chat with the Poday Wala team before any quotation (once)', async () => {
    const created = await api.call(customer, 'POST', '/api/v1/conversations', { projectId });
    expect(created.statusCode).toBe(201);
    conversationId = (created.json() as Conversation).id;
    expect(created.json()).toMatchObject({ canSend: true, myRole: 'CUSTOMER', unreadCount: 0, team: { name: 'Poday Wala team' } });
    const again = await api.call(customer, 'POST', '/api/v1/conversations', { projectId });
    expect(again.statusCode).toBe(200);
    expect((again.json() as Conversation).id).toBe(conversationId);
    const other = await customerWithAddress();
    expect((await api.call(other.user, 'POST', '/api/v1/conversations', { projectId })).statusCode).toBe(404);
    expect((await api.call(other.user, 'GET', `/api/v1/conversations/${conversationId}`)).statusCode).toBe(404);
  });

  it('exchanges messages: staff reply as themselves and the customer sees "Poday Wala · Ayesha"', async () => {
    const photo = await uploadMedia(app, customer, 'CHAT_ATTACHMENT');
    const first = await api.ok<Message>(customer, 'POST', `/api/v1/conversations/${conversationId}/messages`, { body: 'Here is the driveway. Call me on 0300 1234567.', attachmentMediaIds: [photo] }, 201);
    expect(first).toMatchObject({ isMine: true, senderLabel: 'You', safety: null });
    expect(first.attachments[0]?.url).toContain('/media/p/');
    const staffNotice = await noticesOf(staff.id, 'NEW_MESSAGE');
    expect((staffNotice[0]?.data as { route: string }).route).toBe(`/admin/messages/${conversationId}`);

    const inbox = await api.ok<{ items: Conversation[] }>(staff, 'GET', '/api/v1/admin/conversations?unread=true');
    expect(inbox.items[0]).toMatchObject({ id: conversationId, myRole: 'STAFF', unreadCount: 1, lastMessage: { senderLabel: expect.any(String) } });

    const reply = await api.ok<Message>(staff, 'POST', `/api/v1/admin/conversations/${conversationId}/messages`, { body: 'Thanks! We can visit on Monday.' }, 201);
    expect(reply).toMatchObject({ isMine: true, senderLabel: 'You', senderIsStaff: true });
    const cash = await api.ok<Message>(staff, 'POST', `/api/v1/admin/conversations/${conversationId}/messages`, { body: 'Please never pay cash to anyone.' }, 201);
    expect(cash.safety?.flag).toBe('OFF_PLATFORM_PAYMENT');
    expect(await noticesOf(customer.id, 'NEW_MESSAGE')).toHaveLength(1);
    expect((await noticesOf(customer.id, 'NEW_MESSAGE'))[0]?.title).toBe('New message from Poday Wala');
    const audit = await prisma.auditLog.count({ where: { action: 'admin.conversation.message', entityId: conversationId } });
    expect(audit).toBe(2);

    const page = await api.ok<{ items: Message[]; hasMore: boolean }>(customer, 'GET', `/api/v1/conversations/${conversationId}/messages?limit=2`);
    expect(page.items.map((m) => m.senderLabel)).toEqual(['Poday Wala · Ayesha', 'Poday Wala · Ayesha']);
    expect(page.hasMore).toBe(true);
    const older = await api.ok<{ items: Message[] }>(customer, 'GET', `/api/v1/conversations/${conversationId}/messages?before=${page.items[0]!.id}`);
    expect(older.items.map((m) => m.senderLabel)).toEqual(['You']);

    const list = await api.ok<{ items: Conversation[] }>(customer, 'GET', `/api/v1/conversations?projectId=${projectId}`);
    expect(list.items[0]).toMatchObject({ id: conversationId, unreadCount: 2, lastMessage: { senderIsMe: false, senderLabel: 'Poday Wala · Ayesha' } });
    expect(await api.ok(customer, 'POST', `/api/v1/conversations/${conversationId}/read`, {})).toEqual({ readCount: 2 });
    expect(await api.ok(staff, 'POST', `/api/v1/admin/conversations/${conversationId}/read`, {})).toEqual({ readCount: 1 });
    const staffView = await api.ok<{ items: Message[] }>(staff, 'GET', `/api/v1/admin/conversations/${conversationId}/messages`);
    expect(staffView.items[0]?.senderLabel).not.toBe('You');
    expect(staffView.items.filter((m) => m.senderIsStaff).every((m) => m.readAt !== null)).toBe(true);
  });

  it('hides the chat from crew logins that are not on the job', async () => {
    expect((await api.call(crew, 'GET', `/api/v1/admin/conversations/${conversationId}`)).statusCode).toBe(404);
    const list = await api.ok<{ items: unknown[] }>(crew, 'GET', '/api/v1/admin/conversations');
    expect(list.items).toHaveLength(0);
    const outsider = await createUser({ roles: ['ADMIN'], adminPermissions: ['ORDERS'] });
    expect((await api.call(outsider, 'GET', '/api/v1/admin/conversations')).statusCode).toBe(403);
  });

  it('becomes read-only when the project is cancelled', async () => {
    await api.ok(customer, 'POST', `/api/v1/projects/${projectId}/cancel`, { reason: 'Postponed' });
    const view = await api.ok<Conversation & { readOnlyReason: string }>(staff, 'GET', `/api/v1/admin/conversations/${conversationId}`);
    expect(view).toMatchObject({ canSend: false, readOnlyReason: 'This project was cancelled.' });
    expect((await api.call(staff, 'POST', `/api/v1/admin/conversations/${conversationId}/messages`, { body: 'Hello?' })).statusCode).toBe(409);
  });
});
