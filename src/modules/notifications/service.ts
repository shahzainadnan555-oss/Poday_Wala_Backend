/**
 * Notifications - cross-module contract (ARCHITECTURE.md §5). OWNER: ENGAGEMENT.
 *
 *   await notify({ userId, type: 'QUOTATION_RECEIVED', title: 'New quotation', body: '…',
 *                  data: { route: `/project/${projectId}/compare` }, category: 'PROJECTS' });
 *   await notifyMany(staffUserIds, { type: 'NEW_SERVICE_REQUEST', title, body, data, category: 'PROJECTS' });
 *   await notifyTemplate('QUOTATION_RECEIVED', customerId, { projectId, projectTitle, quotationId, total });
 *
 * - NEVER throws into the caller's business flow: failures are logged and `null` / 0 is returned.
 * - Call it AFTER your database transaction commits (a failed insert inside a transaction would abort it).
 * - Channels per recipient follow NotificationPreference (category × channel, ./preferences.ts):
 *     in-app  → a Notification row (ACCOUNT notices are always stored);
 *     push    → Expo push to the user's active devices (./push.ts), sent in the background;
 *     email / SMS → only for critical catalogued types (./templates.ts), sent in the background.
 *   The return value counts in-app rows only (null / 0 when the user turned in-app off for the category).
 * - `data.route` (an app route starting with "/") is the deep link opened when the user taps the
 *   notification; keep `data` small and free of secrets (it is part of the push payload's context).
 * - House fan-out (single-vendor): a notice addressed to the internal house user is delivered to the staff
 *   who handle it instead, with an /admin/... route (./house-fanout.ts).
 */
import { prisma, type NotificationCategory, type Prisma, type PushStatus } from '../../lib/db';
import { emit } from '../../lib/events';
import { findHouseUserId } from '../../lib/house';
import { logger } from '../../lib/logger';
import { runDelivery } from './background';
import { sendNotificationEmails, sendNotificationSms } from './channels';
import { houseFanoutRecipients, rewriteHouseRoute } from './house-fanout';
import { effectiveChannels } from './preferences';
import { deliverPush } from './push';
import { getPushClient } from './push-client';
import { channelPolicyFor, renderTemplate, sanitizeRoute, type NotificationTemplateType, type TemplateParams } from './templates';

export { flushNotificationDeliveries } from './background';
export { NOTIFICATION_TEMPLATES, type NotificationTemplateType, type TemplateParams } from './templates';

/** Input of {@link notify}. `type` is an UPPER_SNAKE_CASE string (e.g. "ORDER_SHIPPED"). */
export interface NotifyInput {
  userId: string;
  type: string;
  title: string;
  body: string;
  /** Deep-link / context data, e.g. { route: '/order/<id>' }. Must be JSON-serialisable. */
  data?: Record<string, unknown>;
  /** Preference category (default ACCOUNT). */
  category?: NotificationCategory;
}

const MAX_TITLE = 200;
const MAX_BODY = 2000;
const MAX_TYPE = 64;

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

interface PreparedContent {
  type: string;
  category: NotificationCategory;
  title: string;
  body: string;
  data: Record<string, unknown> | undefined;
  route: string | null;
}

function prepare(input: Omit<NotifyInput, 'userId'>): PreparedContent {
  const type = input.type.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, MAX_TYPE) || 'GENERAL';
  return {
    type,
    category: input.category ?? 'ACCOUNT',
    title: clip(input.title.trim(), MAX_TITLE),
    body: clip(input.body.trim(), MAX_BODY),
    data: input.data,
    route: sanitizeRoute(input.data?.route),
  };
}

/**
 * Stores the in-app rows and schedules push / email / SMS for `userIds` (deduplicated, existing
 * non-deleted users only). Returns the created rows.
 */
async function deliver(userIds: readonly string[], content: PreparedContent): Promise<Array<{ id: string; userId: string }>> {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return [];
  // One query: existing, non-deleted recipients with their preference row for this category.
  const users = await prisma.user.findMany({
    where: { id: { in: unique }, status: { not: 'DELETED' } },
    select: { id: true, notificationPreferences: { where: { category: content.category }, select: { push: true, email: true, sms: true, inApp: true } } },
  });
  const recipients = users.map((user) => user.id);
  if (recipients.length === 0) return [];

  const policy = channelPolicyFor(content.type, content.category);
  const preferences = new Map(users.map((user) => [user.id, effectiveChannels(content.category, user.notificationPreferences[0] ?? null)]));
  const pushClient = getPushClient();

  const inAppRecipients = recipients.filter((userId) => preferences.get(userId)?.inApp);
  const created = inAppRecipients.length
    ? await prisma.notification.createManyAndReturn({
        data: inAppRecipients.map((userId): Prisma.NotificationCreateManyInput => {
          const pushOn = preferences.get(userId)?.push ?? false;
          const initial: { pushStatus: PushStatus; pushError: string | null } = !pushClient
            ? { pushStatus: 'SKIPPED', pushError: 'PUSH_DISABLED' }
            : !pushOn
              ? { pushStatus: 'SKIPPED', pushError: 'PREFERENCE_OFF' }
              : { pushStatus: 'NOT_SENT', pushError: null };
          return {
            userId,
            type: content.type,
            category: content.category,
            title: content.title,
            body: content.body,
            ...(content.data ? { data: content.data as Prisma.InputJsonValue } : {}),
            ...initial,
          };
        }),
        select: { id: true, userId: true },
      })
    : [];
  for (const row of created) {
    emit('notification.created', { notificationId: row.id, userId: row.userId, type: content.type, category: content.category });
  }

  const notificationOf = new Map(created.map((row) => [row.userId, row.id]));
  const target = (userId: string) => ({ userId, notificationId: notificationOf.get(userId) ?? null });
  const pushTargets = pushClient ? recipients.filter((userId) => preferences.get(userId)?.push).map(target) : [];
  const emailTargets = policy.email ? recipients.filter((userId) => preferences.get(userId)?.email).map(target) : [];
  const smsTargets = policy.sms ? recipients.filter((userId) => preferences.get(userId)?.sms).map(target) : [];

  if (pushTargets.length || emailTargets.length || smsTargets.length) {
    runDelivery(`notify:${content.type}`, async () => {
      const results = await Promise.allSettled([
        pushTargets.length
          ? deliverPush({ type: content.type, category: content.category, title: content.title, body: content.body, route: content.route, priority: policy.priority }, pushTargets, pushClient)
          : Promise.resolve(null),
        emailTargets.length ? sendNotificationEmails(content, emailTargets) : Promise.resolve(0),
        smsTargets.length ? sendNotificationSms(content, smsTargets) : Promise.resolve(0),
      ]);
      for (const result of results) {
        if (result.status === 'rejected') logger.error({ err: result.reason, type: content.type }, 'Notification channel delivery failed');
      }
    });
  }
  return created;
}

/**
 * {@link deliver} with the house fan-out: when the house user is a recipient it is replaced by the staff who
 * handle this kind of notice (staff already addressed directly are not notified twice), and their copy gets
 * the rewritten /admin/... route.
 */
async function deliverWithHouseFanout(userIds: readonly string[], content: PreparedContent): Promise<Array<{ id: string; userId: string }>> {
  const houseUserId = userIds.length > 0 ? await findHouseUserId() : null;
  if (!houseUserId || !userIds.includes(houseUserId)) return deliver(userIds, content);
  const direct = [...new Set(userIds.filter((id) => id !== houseUserId))];
  const staff = (await houseFanoutRecipients(content)).filter((id) => id !== houseUserId && !direct.includes(id));
  const route = rewriteHouseRoute(content.data?.route ?? content.route, content.category);
  const staffContent: PreparedContent = { ...content, data: { ...content.data, route }, route: sanitizeRoute(route) };
  const [directRows, staffRows] = await Promise.all([deliver(direct, content), deliver(staff, staffContent)]);
  return [...directRows, ...staffRows];
}

/** Creates a notification for one user (in-app + channels). Returns the in-app id, or null when skipped or failed. */
export async function notify(input: NotifyInput): Promise<string | null> {
  try {
    const created = await deliverWithHouseFanout([input.userId], prepare(input));
    return created[0]?.id ?? null;
  } catch (error) {
    logger.error({ err: error, userId: input.userId, type: input.type }, 'Notification could not be created');
    return null;
  }
}

/** Creates the same notification for many users (deduplicated). Returns how many in-app rows were created. */
export async function notifyMany(userIds: readonly string[], input: Omit<NotifyInput, 'userId'>): Promise<number> {
  try {
    return (await deliverWithHouseFanout(userIds, prepare(input))).length;
  } catch (error) {
    logger.error({ err: error, type: input.type, recipients: new Set(userIds).size }, 'Notifications could not be created');
    return 0;
  }
}

function templatedInput<T extends NotificationTemplateType>(type: T, params: TemplateParams<T>, extraData?: Record<string, unknown>): Omit<NotifyInput, 'userId'> {
  const rendered = renderTemplate(type, params);
  return {
    type,
    title: rendered.title,
    body: rendered.body,
    category: rendered.category,
    data: { ...(rendered.route ? { route: rendered.route } : {}), ...rendered.data, ...extraData },
  };
}

/**
 * Sends a catalogued notification (./templates.ts) to one user: category, copy, deep link and critical
 * channels come from the catalogue. Never throws; returns the in-app id or null.
 */
export async function notifyTemplate<T extends NotificationTemplateType>(
  type: T,
  userId: string,
  params: TemplateParams<T>,
  options: { data?: Record<string, unknown> } = {},
): Promise<string | null> {
  try {
    return await notify({ userId, ...templatedInput(type, params, options.data) });
  } catch (error) {
    logger.error({ err: error, userId, type }, 'Templated notification could not be created');
    return null;
  }
}

/** {@link notifyTemplate} for many users (same parameters). Returns how many in-app rows were created. */
export async function notifyTemplateMany<T extends NotificationTemplateType>(
  type: T,
  userIds: readonly string[],
  params: TemplateParams<T>,
  options: { data?: Record<string, unknown> } = {},
): Promise<number> {
  try {
    return await notifyMany(userIds, templatedInput(type, params, options.data));
  } catch (error) {
    logger.error({ err: error, type }, 'Templated notifications could not be created');
    return 0;
  }
}
