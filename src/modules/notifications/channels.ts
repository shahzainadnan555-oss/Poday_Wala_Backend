/**
 * Email and SMS channels for critical notifications - OWNER: ENGAGEMENT.
 *
 * Messages go through the AUTH slice's messaging module (sendEmail / sendSms), which resolves only
 * after a provider ACCEPTED the message. Recipients must be ACTIVE users with a VERIFIED email address /
 * mobile number. Owner switches (AppSetting): `notifications.emailEnabled` (default true) and
 * `notifications.smsEnabled` (default true; users opt in per category, SMS is off by default).
 * SMS text is transactional only (PTA rules), GSM-7, one segment, without links or secrets.
 * Failures are logged, never thrown.
 */
import { prisma } from '../../lib/db';
import { logger } from '../../lib/logger';
import { getSetting } from '../../lib/settings';
import { renderBrandedEmail, sendEmail, sendSms } from '../messaging';
import { EMAIL_ENABLED_SETTING, SMS_ENABLED_SETTING } from './preferences';

/** A notification to deliver by email / SMS. */
export interface ChannelContent {
  type: string;
  title: string;
  body: string;
}

/** One recipient (with the in-app notification id, used for provider idempotency). */
export interface ChannelTarget {
  userId: string;
  notificationId: string | null;
}

const SMS_MAX = 160;

/** Replaces characters outside GSM-7 basic set with ASCII equivalents (keeps SMS to 160-char segments). */
export function toGsmText(text: string): string {
  return text
    .replace(/[‘’‛]/g, "'")
    .replace(/[“”‟]/g, '"')
    .replace(/[–—−]/g, '-')
    .replace(/…/g, '...')
    .replace(/[  -​]/g, ' ')
    .replace(/[^\x20-\x7E\n]/g, '')
    .replace(/[\[\]{}\\^~|`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "Poday Wala: <title>. <body>" in GSM-7, at most one segment (160 characters). */
export function notificationSmsText(content: Pick<ChannelContent, 'title' | 'body'>): string {
  const title = toGsmText(content.title).replace(/[.!?]+$/, '');
  const full = `Poday Wala: ${title}. ${toGsmText(content.body)}`;
  return full.length <= SMS_MAX ? full : `${full.slice(0, SMS_MAX - 3).trimEnd()}...`;
}

async function supportEmail(): Promise<string | null> {
  const value = await getSetting('support.email');
  return value || null;
}

function firstName(name: string | null): string | null {
  const first = name?.trim().split(/\s+/)[0];
  return first || null;
}

/** Emails `content` to the targets that have a verified address. */
export async function sendNotificationEmails(content: ChannelContent, targets: readonly ChannelTarget[]): Promise<number> {
  if (targets.length === 0 || !(await getSetting(EMAIL_ENABLED_SETTING, true))) return 0;
  const users = await prisma.user.findMany({
    where: { id: { in: targets.map((t) => t.userId) }, status: 'ACTIVE', email: { not: null }, emailVerifiedAt: { not: null } },
    select: { id: true, email: true, name: true },
  });
  const byId = new Map(users.map((user) => [user.id, user]));
  const help = await supportEmail();
  let sent = 0;
  for (const target of targets) {
    const user = byId.get(target.userId);
    if (!user?.email) continue;
    const name = firstName(user.name);
    const mail = renderBrandedEmail(content.title, {
      preheader: content.body.slice(0, 120),
      heading: content.title,
      paragraphs: [...(name ? [`Hi ${name},`] : []), content.body, 'Open the Poday Wala app to see the details.'],
      note: 'You can choose which emails you receive in the app: Account → Notification settings.',
      supportEmail: help,
    });
    try {
      await sendEmail({
        to: user.email,
        ...mail,
        tags: { purpose: 'notification', type: content.type.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100) || 'notification' },
        ...(target.notificationId ? { idempotencyKey: `notification-${target.notificationId}` } : {}),
      });
      sent += 1;
    } catch (error) {
      logger.warn({ err: error, userId: user.id, type: content.type }, 'Notification email could not be sent');
    }
  }
  return sent;
}

/** Sends `content` by SMS to the targets that have a verified mobile number. */
export async function sendNotificationSms(content: ChannelContent, targets: readonly ChannelTarget[]): Promise<number> {
  if (targets.length === 0 || !(await getSetting(SMS_ENABLED_SETTING, true))) return 0;
  const users = await prisma.user.findMany({
    where: { id: { in: targets.map((t) => t.userId) }, status: 'ACTIVE', phone: { not: null }, phoneVerifiedAt: { not: null } },
    select: { id: true, phone: true },
  });
  const text = notificationSmsText(content);
  let sent = 0;
  for (const user of users) {
    if (!user.phone) continue;
    try {
      await sendSms({ to: user.phone, body: text, purpose: 'TRANSACTIONAL' });
      sent += 1;
    } catch (error) {
      logger.warn({ err: error, userId: user.id, type: content.type }, 'Notification SMS could not be sent');
    }
  }
  return sent;
}
