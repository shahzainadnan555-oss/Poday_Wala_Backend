import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { on, removeAllListeners } from '../../src/lib/events';
import { setSetting } from '../../src/lib/settings';
import { clearDevOutbox, getDevOutbox, lastDevMessageTo } from '../../src/modules/messaging/outbox';
import { notificationSmsText, toGsmText } from '../../src/modules/notifications/channels';
import { resetPushClientForTests, setPushClientForTests } from '../../src/modules/notifications/push-client';
import { flushNotificationDeliveries, notify, notifyMany, notifyTemplate, notifyTemplateMany } from '../../src/modules/notifications/service';
import { channelPolicyFor, NOTIFICATION_TEMPLATES, renderTemplate, sanitizeRoute } from '../../src/modules/notifications/templates';
import { createUser, resetDb } from '../helpers';
import { createPushToken, FakePushClient } from './helpers';

describe('notifications service', () => {
  beforeEach(async () => {
    await resetDb();
    removeAllListeners();
    resetPushClientForTests();
    clearDevOutbox();
  });

  afterEach(async () => {
    await flushNotificationDeliveries();
    resetPushClientForTests();
  });

  it('creates an in-app notification (push SKIPPED when push is disabled, as in tests by default)', async () => {
    const user = await createUser();
    const events: string[] = [];
    on('notification.created', ({ notificationId }) => {
      events.push(notificationId);
    });
    const id = await notify({
      userId: user.id,
      type: 'QUOTATION_RECEIVED',
      title: 'New quotation',
      body: 'Rawal Paving Works sent a quotation.',
      data: { route: '/project/123/compare' },
      category: 'PROJECTS',
    });
    expect(id).toEqual(expect.any(String));
    const row = await prisma.notification.findUniqueOrThrow({ where: { id: id as string } });
    expect(row).toMatchObject({ userId: user.id, type: 'QUOTATION_RECEIVED', category: 'PROJECTS', pushStatus: 'SKIPPED', pushError: 'PUSH_DISABLED', readAt: null });
    expect(row.data).toEqual({ route: '/project/123/compare' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual([id]);
  });

  it('honours NotificationPreference.inApp, except for ACCOUNT notices', async () => {
    const user = await createUser();
    await prisma.notificationPreference.create({ data: { userId: user.id, category: 'PROMOTIONS', inApp: false } });
    await prisma.notificationPreference.create({ data: { userId: user.id, category: 'ACCOUNT', inApp: false } });
    expect(await notify({ userId: user.id, type: 'PROMO', title: 'Sale', body: '20% off', category: 'PROMOTIONS' })).toBeNull();
    expect(await notify({ userId: user.id, type: 'PASSWORD_CHANGED', title: 'Password changed', body: 'Your password was changed.' })).not.toBeNull();
    expect(await prisma.notification.count({ where: { userId: user.id } })).toBe(1);
  });

  it('never throws into the caller (returns null / 0 on failure or unknown users)', async () => {
    expect(await notify({ userId: '0190f0f0-0000-7000-8000-000000000000', type: 'X', title: 'x', body: 'x' })).toBeNull();
    expect(await notifyMany(['0190f0f0-0000-7000-8000-000000000000'], { type: 'X', title: 'x', body: 'x' })).toBe(0);
    expect(await notify({ userId: 'not-a-uuid', type: 'X', title: 'x', body: 'x' })).toBeNull();
  });

  it('notifyMany deduplicates recipients, skips deleted users and respects preferences', async () => {
    const [a, b, c, gone] = await Promise.all([createUser(), createUser(), createUser(), createUser({ status: 'DELETED' })]);
    if (!a || !b || !c || !gone) throw new Error('users not created');
    await prisma.notificationPreference.create({ data: { userId: c.id, category: 'PROJECTS', inApp: false } });
    const count = await notifyMany([a.id, b.id, a.id, c.id, gone.id, '0190f0f0-0000-7000-8000-000000000000'], {
      type: 'NEW_LEAD',
      title: 'New lead',
      body: 'A project matches you.',
      category: 'PROJECTS',
    });
    expect(count).toBe(2);
    expect(await prisma.notification.count({ where: { type: 'NEW_LEAD' } })).toBe(2);
  });

  it('notifyTemplate renders the catalogued copy, category and deep link', async () => {
    const user = await createUser();
    const projectId = '0190f0f0-0000-7000-8000-00000000abcd';
    const quotationId = '0190f0f0-0000-7000-8000-00000000abce';
    const id = await notifyTemplate('QUOTATION_RECEIVED', user.id, { projectId, projectTitle: 'Front lawn makeover', quotationId, total: 85_000 });
    const row = await prisma.notification.findUniqueOrThrow({ where: { id: id as string } });
    expect(row).toMatchObject({ type: 'QUOTATION_RECEIVED', category: 'PROJECTS', title: 'Your quotation is ready' });
    expect(row.body).toBe('Poday Wala sent your quotation of Rs 85,000 for "Front lawn makeover".');
    expect(row.data).toEqual({ route: `/quotation/${quotationId}`, projectId, quotationId });

    const many = await notifyTemplateMany('SERVICE_REQUEST_RECEIVED', [user.id, user.id], { projectId, projectTitle: 'Lawn', targetHours: 48 });
    expect(many).toBe(1);
  });

  it('every catalogued template renders an app route (or null) and a non-empty title/body', () => {
    const sample: Record<string, unknown> = {
      projectId: 'p1',
      quotationId: 'q1',
      bookingId: 'b1',
      orderId: 'o1',
      orderGroupId: 'g1',
      route: '/orders',
      conversationId: 'c1',
      paymentId: 'pay1',
      sessionId: 's1',
      listingId: 'l1',
      visitAt: '2026-12-01T00:00:00.000Z',
      leadFirstName: 'Imran',
      targetHours: 48,
      projectTitle: 'Lawn',
      professionalName: 'Pro',
      supplierName: 'Supplier',
      senderName: 'Ayesha',
      placeName: 'F-7, Islamabad',
      milestoneTitle: 'Base',
      orderRef: 'PW-ORD-ABC123',
      reason: 'Out of stock.',
      amount: 1250,
      total: 1250,
      count: 2,
      methodLabel: 'JazzCash',
      description: 'Order PW-ORD-ABC123',
      refundRef: 'PW-RFD-ABC123',
      reference: 'BANK-123',
      audience: 'PROFESSIONAL',
      planName: 'Pro Plus',
      endsAt: '2026-12-01T00:00:00.000Z',
      startsAt: '2026-12-01T00:00:00.000Z',
      itemCount: 3,
      firstItemName: 'Interlocking pavers',
    };
    for (const type of Object.keys(NOTIFICATION_TEMPLATES) as Array<keyof typeof NOTIFICATION_TEMPLATES>) {
      const rendered = renderTemplate(type, sample as never);
      expect(rendered.title.length, type).toBeGreaterThan(0);
      expect(rendered.body.length, type).toBeGreaterThan(0);
      if (rendered.route !== null) expect(sanitizeRoute(rendered.route), type).toBe(rendered.route);
    }
  });

  it('channel policy: critical types use email/SMS, security alerts and promotions never do', () => {
    expect(channelPolicyFor('PAYMENT_SUCCEEDED', 'PAYMENTS')).toEqual({ priority: 'high', email: true, sms: true });
    expect(channelPolicyFor('QUOTATION_RECEIVED', 'PROJECTS')).toEqual({ priority: 'high', email: true, sms: false });
    expect(channelPolicyFor('SECURITY_PASSWORD_CHANGED', 'ACCOUNT')).toEqual({ priority: 'high', email: false, sms: false });
    expect(channelPolicyFor('SPONSORED_LISTING_ENDED', 'PROMOTIONS')).toEqual({ priority: 'normal', email: false, sms: false });
    // A critical type sent under a category without SMS support never goes out by SMS.
    expect(channelPolicyFor('PAYMENT_SUCCEEDED', 'PROMOTIONS').sms).toBe(false);
  });

  it('sanitizes routes (in-app paths only)', () => {
    expect(sanitizeRoute('/order/1')).toBe('/order/1');
    expect(sanitizeRoute('https://evil.example')).toBeNull();
    expect(sanitizeRoute('//evil.example')).toBeNull();
    expect(sanitizeRoute('/a b')).toBeNull();
    expect(sanitizeRoute(42)).toBeNull();
  });

  it('emails critical notifications to verified addresses and honours the email preference', async () => {
    const verified = await createUser({ email: 'payer@example.com', emailVerified: true });
    const unverified = await createUser({ email: 'unverified@example.com', emailVerified: false });
    const optedOut = await createUser({ email: 'optout@example.com', emailVerified: true });
    await prisma.notificationPreference.create({ data: { userId: optedOut.id, category: 'PAYMENTS', email: false } });
    const params = { paymentId: '0190f0f0-0000-7000-8000-0000000000aa', amount: 12500, methodLabel: 'JazzCash', description: 'Order PW-ORD-7K3D9Q' };
    for (const user of [verified, unverified, optedOut]) await notifyTemplate('PAYMENT_SUCCEEDED', user.id, params);
    await flushNotificationDeliveries();

    const mail = lastDevMessageTo('email', 'payer@example.com');
    expect(mail?.subject).toBe('Payment successful');
    expect(mail?.body).toContain('Rs 12,500 paid digitally via JazzCash for Order PW-ORD-7K3D9Q.');
    expect(lastDevMessageTo('email', 'unverified@example.com')).toBeUndefined();
    expect(lastDevMessageTo('email', 'optout@example.com')).toBeUndefined();
    // All three still got the in-app notification.
    expect(await prisma.notification.count({ where: { type: 'PAYMENT_SUCCEEDED' } })).toBe(3);
  });

  it('does not email non-critical or security notifications (AUTH emails security alerts itself)', async () => {
    const user = await createUser({ email: 'quiet@example.com', emailVerified: true });
    await notify({ userId: user.id, type: 'SECURITY_PASSWORD_CHANGED', title: 'Password changed', body: 'x', category: 'ACCOUNT' });
    await notify({ userId: user.id, type: 'NEW_LEAD', title: 'New lead', body: 'x', category: 'PROJECTS' });
    await flushNotificationDeliveries();
    expect(getDevOutbox().filter((message) => message.to === 'quiet@example.com')).toHaveLength(0);
  });

  it('sends SMS only to users who opted in, with a verified mobile, when the owner allows SMS', async () => {
    const optedIn = await createUser({ phoneVerified: true });
    const defaultUser = await createUser({ phoneVerified: true });
    await prisma.notificationPreference.create({ data: { userId: optedIn.id, category: 'PAYMENTS', sms: true } });
    const params = { paymentId: '0190f0f0-0000-7000-8000-0000000000ab', amount: 999, methodLabel: 'Easypaisa', description: 'AI design package Multi-concept' };
    await notifyTemplate('PAYMENT_SUCCEEDED', optedIn.id, params);
    await notifyTemplate('PAYMENT_SUCCEEDED', defaultUser.id, params);
    await flushNotificationDeliveries();
    const sms = lastDevMessageTo('sms', optedIn.phone as string);
    expect(sms?.body.startsWith('Poday Wala: Payment successful. Rs 999 paid digitally via Easypaisa')).toBe(true);
    expect((sms?.body.length ?? 0) <= 160).toBe(true);
    expect(lastDevMessageTo('sms', defaultUser.phone as string)).toBeUndefined();

    clearDevOutbox();
    const admin = await createUser({ roles: ['ADMIN'], adminPermissions: ['SUPER_ADMIN'] });
    await setSetting('notifications.smsEnabled', false, admin.id);
    await notifyTemplate('PAYMENT_SUCCEEDED', optedIn.id, params);
    await flushNotificationDeliveries();
    expect(lastDevMessageTo('sms', optedIn.phone as string)).toBeUndefined();
  });

  it('SMS text is GSM-7 and one segment', () => {
    expect(toGsmText('Work “started” – it’s on… ✅ اردو')).toBe('Work "started" - it\'s on...');
    const text = notificationSmsText({ title: 'Booking cancelled', body: 'x'.repeat(400) });
    expect(text.length).toBe(160);
    expect(text.endsWith('...')).toBe(true);
  });

  it('does not push to users who turned push off for the category', async () => {
    const client = new FakePushClient();
    setPushClientForTests(client);
    const user = await createUser();
    await createPushToken(user.id);
    await prisma.notificationPreference.create({ data: { userId: user.id, category: 'PROJECTS', push: false } });
    const id = await notifyTemplate('NEW_MESSAGE', user.id, { conversationId: '0190f0f0-0000-7000-8000-0000000000ac', senderName: 'Bilal' });
    await flushNotificationDeliveries();
    expect(client.sendCalls).toHaveLength(0);
    expect(await prisma.notification.findUniqueOrThrow({ where: { id: id as string } })).toMatchObject({ pushStatus: 'SKIPPED', pushError: 'PREFERENCE_OFF' });
  });

  it('pushes even when in-app is off for the category (channels are independent)', async () => {
    const client = new FakePushClient();
    setPushClientForTests(client);
    const user = await createUser();
    await createPushToken(user.id);
    await prisma.notificationPreference.create({ data: { userId: user.id, category: 'AI', inApp: false } });
    const id = await notifyTemplate('AI_DESIGN_READY', user.id, { sessionId: '0190f0f0-0000-7000-8000-0000000000ad' });
    await flushNotificationDeliveries();
    expect(id).toBeNull();
    expect(client.messages).toHaveLength(1);
    expect(client.messages[0]?.data).toMatchObject({ notificationId: null, route: '/design/0190f0f0-0000-7000-8000-0000000000ad', type: 'AI_DESIGN_READY' });
    expect(await prisma.pushTicket.count()).toBe(1);
  });
});
