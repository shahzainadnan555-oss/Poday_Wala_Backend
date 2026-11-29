/**
 * Notification preferences per category and channel - OWNER: ENGAGEMENT.
 *
 * A missing NotificationPreference row means the defaults: push on, email on, SMS off, in-app on.
 * Effective values also apply the category rules of ./templates.ts CATEGORY_INFO: unsupported channels
 * are always off (e.g. no SMS for PROMOTIONS - PTA rules) and locked channels are always on (ACCOUNT
 * in-app and email - security information must reach the user).
 */
import { prisma, type Db, type NotificationCategory } from '../../lib/db';
import { badRequest } from '../../lib/errors';
import { getSetting } from '../../lib/settings';
import { CATEGORY_INFO, NOTIFICATION_CATEGORIES, type ChannelFlags } from './templates';

/** Defaults when the user never changed a category. */
export const DEFAULT_CHANNELS: ChannelFlags = { push: true, email: true, sms: false, inApp: true };

/** Owner switch for notification SMS (AppSetting; SMS costs money per message). */
export const SMS_ENABLED_SETTING = 'notifications.smsEnabled';
/** Owner switch for notification emails (AppSetting). */
export const EMAIL_ENABLED_SETTING = 'notifications.emailEnabled';

const CHANNELS = ['push', 'email', 'sms', 'inApp'] as const;
type Channel = (typeof CHANNELS)[number];

/** Applies the category's supported / locked channel rules to stored (or default) values. */
export function effectiveChannels(category: NotificationCategory, stored: ChannelFlags | null): ChannelFlags {
  const info = CATEGORY_INFO[category];
  const base = stored ?? DEFAULT_CHANNELS;
  const out = { ...base };
  for (const channel of CHANNELS) {
    if (!info.supported[channel]) out[channel] = false;
    else if (info.locked[channel]) out[channel] = true;
  }
  return out;
}

/** One category of GET /notifications/preferences. */
export interface NotificationPreferenceDTO {
  category: NotificationCategory;
  label: string;
  description: string;
  push: boolean;
  email: boolean;
  sms: boolean;
  inApp: boolean;
  /** Channels this category can use at all (an unsupported channel is always false). */
  supported: ChannelFlags;
  /** Channels that cannot be turned off for this category (always true). */
  locked: ChannelFlags;
}

/** GET /notifications/preferences response. */
export interface NotificationPreferencesDTO {
  categories: NotificationPreferenceDTO[];
  channels: {
    push: { activeDevices: number };
    email: { address: string | null; verified: boolean; enabled: boolean };
    sms: { phone: string | null; verified: boolean; enabled: boolean };
  };
}

/** Builds the preferences screen data of a user. */
export async function getPreferences(userId: string, db: Db = prisma): Promise<NotificationPreferencesDTO> {
  const [rows, user, activeDevices, smsEnabled, emailEnabled] = await Promise.all([
    db.notificationPreference.findMany({ where: { userId } }),
    db.user.findUnique({ where: { id: userId }, select: { email: true, emailVerifiedAt: true, phone: true, phoneVerifiedAt: true } }),
    db.pushToken.count({ where: { userId, active: true } }),
    getSetting(SMS_ENABLED_SETTING, true),
    getSetting(EMAIL_ENABLED_SETTING, true),
  ]);
  const byCategory = new Map(rows.map((row) => [row.category, row]));
  return {
    categories: NOTIFICATION_CATEGORIES.map((category) => {
      const info = CATEGORY_INFO[category];
      const row = byCategory.get(category);
      const effective = effectiveChannels(category, row ? { push: row.push, email: row.email, sms: row.sms, inApp: row.inApp } : null);
      return {
        category,
        label: info.label,
        description: info.description,
        ...effective,
        supported: { ...info.supported },
        locked: { ...info.locked },
      };
    }),
    channels: {
      push: { activeDevices },
      email: { address: user?.email ?? null, verified: Boolean(user?.email && user.emailVerifiedAt), enabled: emailEnabled },
      sms: { phone: user?.phone ?? null, verified: Boolean(user?.phone && user.phoneVerifiedAt), enabled: smsEnabled },
    },
  };
}

/** One entry of PUT /notifications/preferences. */
export interface PreferenceUpdate {
  category: NotificationCategory;
  push?: boolean;
  email?: boolean;
  sms?: boolean;
  inApp?: boolean;
}

/**
 * Validates and stores preference changes (unspecified channels keep their value). Turning on an
 * unsupported channel or turning off a locked one is a 400 VALIDATION_ERROR naming the field.
 */
export async function updatePreferences(userId: string, updates: readonly PreferenceUpdate[]): Promise<NotificationPreferencesDTO> {
  const fields: Record<string, string> = {};
  updates.forEach((update, index) => {
    const info = CATEGORY_INFO[update.category];
    for (const channel of CHANNELS) {
      const value = update[channel];
      if (value === undefined) continue;
      if (value && !info.supported[channel]) fields[`categories.${index}.${channel}`] = `${channelLabel(channel)} is not available for ${info.label}.`;
      if (!value && info.locked[channel]) fields[`categories.${index}.${channel}`] = `${channelLabel(channel)} notices for ${info.label} cannot be turned off.`;
    }
  });
  const problems = Object.values(fields);
  if (problems.length > 0) throw badRequest(problems.length === 1 ? (problems[0] as string) : 'Please check the highlighted settings.', { fields });

  await prisma.$transaction(async (tx) => {
    for (const update of updates) {
      const current = await tx.notificationPreference.findUnique({ where: { userId_category: { userId, category: update.category } } });
      const base = current ?? DEFAULT_CHANNELS;
      const next = effectiveChannels(update.category, {
        push: update.push ?? base.push,
        email: update.email ?? base.email,
        sms: update.sms ?? base.sms,
        inApp: update.inApp ?? base.inApp,
      });
      await tx.notificationPreference.upsert({
        where: { userId_category: { userId, category: update.category } },
        create: { userId, category: update.category, ...next },
        update: next,
      });
    }
  });
  return getPreferences(userId);
}

function channelLabel(channel: Channel): string {
  switch (channel) {
    case 'push':
      return 'Push';
    case 'email':
      return 'Email';
    case 'sms':
      return 'SMS';
    default:
      return 'In-app';
  }
}
