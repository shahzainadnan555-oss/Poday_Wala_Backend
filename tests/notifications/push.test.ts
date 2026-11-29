import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { resetPushClientForTests, setPushClientForTests } from '../../src/modules/notifications/push-client';
import { processPushReceipts } from '../../src/modules/notifications/receipts';
import { flushNotificationDeliveries, notify, notifyMany, notifyTemplate } from '../../src/modules/notifications/service';
import { createUser, resetDb } from '../helpers';
import { createPushToken, FakePushClient } from './helpers';

const MINUTE = 60_000;

describe('Expo push delivery', () => {
  let client: FakePushClient;

  beforeEach(async () => {
    await resetDb();
    client = new FakePushClient();
    setPushClientForTests(client);
  });

  afterEach(async () => {
    await flushNotificationDeliveries();
    resetPushClientForTests();
  });

  it('sends one message per active device and stores the tickets', async () => {
    const user = await createUser();
    const phone = await createPushToken(user.id, { platform: 'android' });
    const tablet = await createPushToken(user.id, { platform: 'ios' });
    await createPushToken(user.id, { active: false });
    const id = await notifyTemplate('BOOKING_PAYMENT_RECEIVED', user.id, { bookingId: '0190f0f0-0000-7000-8000-0000000000b1', projectTitle: 'Driveway paving' });
    await flushNotificationDeliveries();

    expect(client.sendCalls).toHaveLength(1);
    const messages = client.messages;
    expect(messages.map((m) => m.to).sort()).toEqual([phone.token, tablet.token].sort());
    expect(messages[0]).toMatchObject({
      title: 'Customer paid - schedule the job',
      sound: 'default',
      priority: 'high',
      channelId: 'default',
      badge: 1,
      data: { notificationId: id, route: '/admin/jobs/0190f0f0-0000-7000-8000-0000000000b1', type: 'BOOKING_PAYMENT_RECEIVED', category: 'PROJECTS' },
    });
    expect(await prisma.pushTicket.count({ where: { notificationId: id as string, status: 'PENDING' } })).toBe(2);
    expect(await prisma.notification.findUniqueOrThrow({ where: { id: id as string } })).toMatchObject({ pushStatus: 'SENT', pushError: null });
  });

  it('marks notifications SKIPPED when the user has no active device', async () => {
    const user = await createUser();
    const id = await notify({ userId: user.id, type: 'NEW_LEAD', title: 'New lead', body: 'x', category: 'PROJECTS' });
    await flushNotificationDeliveries();
    expect(client.sendCalls).toHaveLength(0);
    expect(await prisma.notification.findUniqueOrThrow({ where: { id: id as string } })).toMatchObject({ pushStatus: 'SKIPPED', pushError: 'NO_ACTIVE_DEVICE' });
  });

  it('chunks large fan-outs into requests of at most 100 messages', async () => {
    const users = await Promise.all(Array.from({ length: 3 }, () => createUser()));
    for (const user of users) {
      for (let i = 0; i < 50; i += 1) await createPushToken(user.id);
    }
    const created = await notifyMany(
      users.map((u) => u.id),
      { type: 'NEW_LEAD', title: 'New lead', body: 'A project matches you.', category: 'PROJECTS', data: { route: '/pro/lead/1' } },
    );
    await flushNotificationDeliveries();
    expect(created).toBe(3);
    expect(client.sendCalls.map((call) => call.length)).toEqual([100, 50]);
    expect(await prisma.pushTicket.count()).toBe(150);
    expect(await prisma.notification.count({ where: { pushStatus: 'SENT' } })).toBe(3);
  });

  it('deactivates a token at once when its ticket says DeviceNotRegistered', async () => {
    const user = await createUser();
    const dead = await createPushToken(user.id);
    const alive = await createPushToken(user.id);
    client.ticketFor = (message) =>
      message.to === dead.token ? { status: 'error', message: 'not registered', details: { error: 'DeviceNotRegistered' } } : { status: 'ok', id: crypto.randomUUID() };
    const id = await notify({ userId: user.id, type: 'NEW_LEAD', title: 'New lead', body: 'x', category: 'PROJECTS' });
    await flushNotificationDeliveries();
    expect(await prisma.pushToken.findUniqueOrThrow({ where: { id: dead.id } })).toMatchObject({ active: false, deactivatedReason: 'DEVICE_NOT_REGISTERED' });
    expect((await prisma.pushToken.findUniqueOrThrow({ where: { id: alive.id } })).active).toBe(true);
    expect(await prisma.notification.findUniqueOrThrow({ where: { id: id as string } })).toMatchObject({ pushStatus: 'SENT' });
  });

  it('records FAILED with the error when every ticket fails, and never throws on request errors', async () => {
    const user = await createUser();
    await createPushToken(user.id);
    client.ticketFor = () => ({ status: 'error', message: 'too big', details: { error: 'MessageTooBig' } });
    const first = await notify({ userId: user.id, type: 'NEW_LEAD', title: 'New lead', body: 'x', category: 'PROJECTS' });
    await flushNotificationDeliveries();
    expect(await prisma.notification.findUniqueOrThrow({ where: { id: first as string } })).toMatchObject({ pushStatus: 'FAILED', pushError: 'MessageTooBig' });

    client.sendError = Object.assign(new Error('Expo is down'), { statusCode: 503 });
    const second = await notify({ userId: user.id, type: 'NEW_LEAD', title: 'New lead', body: 'x', category: 'PROJECTS' });
    expect(second).toEqual(expect.any(String));
    await flushNotificationDeliveries();
    expect(await prisma.notification.findUniqueOrThrow({ where: { id: second as string } })).toMatchObject({ pushStatus: 'FAILED', pushError: 'EXPO_HTTP_503' });
  });

  it('deactivates invalid token strings without sending to them', async () => {
    const user = await createUser();
    const broken = await prisma.pushToken.create({ data: { userId: user.id, token: 'not-an-expo-token', platform: 'android' } });
    await notify({ userId: user.id, type: 'NEW_LEAD', title: 'New lead', body: 'x', category: 'PROJECTS' });
    await flushNotificationDeliveries();
    expect(client.sendCalls).toHaveLength(0);
    expect(await prisma.pushToken.findUniqueOrThrow({ where: { id: broken.id } })).toMatchObject({ active: false, deactivatedReason: 'INVALID_TOKEN' });
  });

  it('clips long push text and keeps the full text in-app', async () => {
    const user = await createUser();
    await createPushToken(user.id);
    const body = `${'Long update. '.repeat(40)}End.`;
    const id = await notify({ userId: user.id, type: 'PROGRESS_UPDATE', title: 'Update', body, category: 'PROJECTS' });
    await flushNotificationDeliveries();
    expect((client.messages[0]?.body ?? '').length).toBeLessThanOrEqual(240);
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: id as string } })).body).toBe(body.trim());
  });
});

describe('Expo push receipts job', () => {
  let client: FakePushClient;

  beforeEach(async () => {
    await resetDb();
    client = new FakePushClient();
    setPushClientForTests(client);
  });

  afterEach(async () => {
    await flushNotificationDeliveries();
    resetPushClientForTests();
  });

  async function sendTo(tokens: number): Promise<{ userId: string; notificationId: string; tokenIds: string[] }> {
    const user = await createUser();
    const rows = [];
    for (let i = 0; i < tokens; i += 1) rows.push(await createPushToken(user.id, { lastSeenAt: new Date(Date.now() - 60 * MINUTE) }));
    const id = await notify({ userId: user.id, type: 'JOB_STARTED', title: 'Work started', body: 'x', category: 'PROJECTS' });
    await flushNotificationDeliveries();
    return { userId: user.id, notificationId: id as string, tokenIds: rows.map((row) => row.id) };
  }

  it('checks receipts after 15 minutes: ok, DeviceNotRegistered (token deactivated), credentials errors', async () => {
    const { notificationId, tokenIds } = await sendTo(3);
    const tickets = await prisma.pushTicket.findMany({ where: { notificationId }, orderBy: { createdAt: 'asc' } });
    expect(tickets).toHaveLength(3);
    const byToken = new Map(tickets.map((t) => [t.pushTokenId, t]));
    const [okToken, deadToken, credToken] = tokenIds as [string, string, string];
    client.receipts = {
      [byToken.get(okToken)!.receiptId]: { status: 'ok' },
      [byToken.get(deadToken)!.receiptId]: { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } },
      [byToken.get(credToken)!.receiptId]: { status: 'error', message: 'creds', details: { error: 'InvalidCredentials' } },
    };

    // Too early: nothing is fetched.
    const early = await processPushReceipts({ now: new Date(Date.now() + 5 * MINUTE), client });
    expect(early.checked).toBe(0);
    expect(client.receiptCalls).toHaveLength(0);

    const summary = await processPushReceipts({ now: new Date(Date.now() + 16 * MINUTE), client });
    expect(summary).toMatchObject({ checked: 3, ok: 1, errors: 2, deactivatedTokens: 1, failedNotifications: 0 });
    expect(await prisma.pushTicket.findUniqueOrThrow({ where: { id: byToken.get(okToken)!.id } })).toMatchObject({ status: 'OK' });
    expect(await prisma.pushTicket.findUniqueOrThrow({ where: { id: byToken.get(deadToken)!.id } })).toMatchObject({ status: 'ERROR', error: 'DeviceNotRegistered' });
    expect(await prisma.pushToken.findUniqueOrThrow({ where: { id: deadToken } })).toMatchObject({ active: false, deactivatedReason: 'DEVICE_NOT_REGISTERED' });
    expect((await prisma.pushToken.findUniqueOrThrow({ where: { id: credToken } })).active).toBe(true);
    // One device got it, so the notification stays SENT.
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: notificationId } })).pushStatus).toBe('SENT');
  });

  it('marks the notification FAILED when every receipt is an error, and leaves not-ready receipts pending', async () => {
    const { notificationId } = await sendTo(2);
    const tickets = await prisma.pushTicket.findMany({ where: { notificationId } });
    const [first, second] = tickets as [(typeof tickets)[number], (typeof tickets)[number]];
    client.receipts = { [first.receiptId]: { status: 'error', message: 'x', details: { error: 'MessageRateExceeded' } } };
    await processPushReceipts({ now: new Date(Date.now() + 16 * MINUTE), client });
    expect((await prisma.pushTicket.findUniqueOrThrow({ where: { id: second.id } })).status).toBe('PENDING');
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: notificationId } })).pushStatus).toBe('SENT');

    client.receipts[second.receiptId] = { status: 'error', message: 'x', details: { error: 'DeviceNotRegistered' } };
    const summary = await processPushReceipts({ now: new Date(Date.now() + 20 * MINUTE), client });
    expect(summary.failedNotifications).toBe(1);
    expect(await prisma.notification.findUniqueOrThrow({ where: { id: notificationId } })).toMatchObject({ pushStatus: 'FAILED', pushError: expect.any(String) });
  });

  it('does not deactivate a token that was re-registered after the push was sent', async () => {
    const { notificationId, tokenIds } = await sendTo(1);
    const tokenId = tokenIds[0] as string;
    const ticket = await prisma.pushTicket.findFirstOrThrow({ where: { notificationId } });
    await prisma.pushToken.update({ where: { id: tokenId }, data: { lastSeenAt: new Date(Date.now() + MINUTE) } });
    client.receipts = { [ticket.receiptId]: { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } } };
    await processPushReceipts({ now: new Date(Date.now() + 16 * MINUTE), client });
    expect((await prisma.pushToken.findUniqueOrThrow({ where: { id: tokenId } })).active).toBe(true);
  });

  it('retries after a receipts request error, expires tickets after 24 h and deletes them after 3 days', async () => {
    const { notificationId } = await sendTo(1);
    client.receiptsError = new Error('network down');
    const failed = await processPushReceipts({ now: new Date(Date.now() + 16 * MINUTE), client });
    expect(failed.checked).toBe(0);
    expect((await prisma.pushTicket.findFirstOrThrow({ where: { notificationId } })).status).toBe('PENDING');

    const expired = await processPushReceipts({ now: new Date(Date.now() + 25 * 60 * MINUTE), client });
    expect(expired.expired).toBe(1);
    expect((await prisma.pushTicket.findFirstOrThrow({ where: { notificationId } })).status).toBe('EXPIRED');

    const cleaned = await processPushReceipts({ now: new Date(Date.now() + 4 * 24 * 60 * MINUTE), client });
    expect(cleaned.deleted).toBe(1);
    expect(await prisma.pushTicket.count()).toBe(0);
  });

  it('turns deliveries interrupted for 30 minutes into FAILED / INTERRUPTED', async () => {
    const user = await createUser();
    const stuck = await prisma.notification.create({
      data: { userId: user.id, type: 'X', title: 'x', body: 'x', pushStatus: 'NOT_SENT', createdAt: new Date(Date.now() - 31 * MINUTE) },
    });
    const fresh = await prisma.notification.create({ data: { userId: user.id, type: 'X', title: 'x', body: 'x', pushStatus: 'NOT_SENT' } });
    const summary = await processPushReceipts({ client: null });
    expect(summary.interrupted).toBe(1);
    expect(await prisma.notification.findUniqueOrThrow({ where: { id: stuck.id } })).toMatchObject({ pushStatus: 'FAILED', pushError: 'INTERRUPTED' });
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: fresh.id } })).pushStatus).toBe('NOT_SENT');
  });

  it('is registered as a background job', async () => {
    const { listJobs } = await import('../../src/lib/jobs');
    await import('../../src/modules/notifications/jobs');
    expect(listJobs().find((job) => job.name === 'notifications.pushReceipts')).toEqual({ name: 'notifications.pushReceipts', everyMs: 5 * MINUTE });
  });
});
