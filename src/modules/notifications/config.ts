/**
 * Push configuration - OWNER: ENGAGEMENT (docs/integrations/messaging.md §4, decision D6).
 *
 *   EXPO_ACCESS_TOKEN            optional. Required by the Expo Push Service once "enhanced push security"
 *                                is switched on for the Expo project (recommended for production).
 *   PUSH_NOTIFICATIONS_ENABLED   default true. false = never call the Expo Push Service (notifications are
 *                                still stored in-app; their pushStatus becomes SKIPPED / "PUSH_DISABLED").
 *
 * Variables are re-read whenever they change (tests set process.env at runtime). Expo needs no
 * FCM/APNs credentials on our server: those live in EAS. Push never runs in tests unless a test injects
 * a client (see ./push-client.ts).
 */
import { z } from 'zod';

import { readEnvSource } from '../../config/env';
import { logger } from '../../lib/logger';

/** Effective push configuration. */
export interface PushConfig {
  enabled: boolean;
  /** Expo access token for enhanced push security (null = not configured). */
  accessToken: string | null;
}

const pushEnvSchema = z.object({
  EXPO_ACCESS_TOKEN: z.string().min(10, 'EXPO_ACCESS_TOKEN looks too short.').max(500).optional(),
  PUSH_NOTIFICATIONS_ENABLED: z.stringbool().default(true),
});

let cached: { key: string; config: PushConfig } | null = null;

/** Parses the push configuration from an environment source. Pure - exported for tests. */
export function parsePushConfig(source: Record<string, string>): PushConfig {
  const parsed = pushEnvSchema.safeParse(source);
  if (!parsed.success) {
    logger.error({ issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`) }, 'Invalid push configuration - push notifications are disabled');
    return { enabled: false, accessToken: null };
  }
  return { enabled: parsed.data.PUSH_NOTIFICATIONS_ENABLED, accessToken: parsed.data.EXPO_ACCESS_TOKEN ?? null };
}

/** The current push configuration (re-parsed when the relevant variables change). */
export function getPushConfig(): PushConfig {
  const source = readEnvSource();
  const relevant = { EXPO_ACCESS_TOKEN: source.EXPO_ACCESS_TOKEN, PUSH_NOTIFICATIONS_ENABLED: source.PUSH_NOTIFICATIONS_ENABLED };
  const key = JSON.stringify(relevant);
  if (cached?.key === key) return cached.config;
  const clean: Record<string, string> = {};
  for (const [name, value] of Object.entries(relevant)) if (value !== undefined) clean[name] = value;
  const config = parsePushConfig(clean);
  cached = { key, config };
  return config;
}

// ---------------------------------------------------------------------------------------------------
// Abandoned-cart reminders (./cart-reminders.ts, job "notifications.cartReminders")
// ---------------------------------------------------------------------------------------------------

/**
 *   CART_REMINDERS_ENABLED        default true. false = the job sends nothing.
 *   CART_REMINDER_DELAY_MINUTES   default 180 (3 hours), 15 - 10080. How long a cart must stay untouched
 *                                 before its owner gets ONE reminder.
 */
export interface CartReminderConfig {
  enabled: boolean;
  delayMinutes: number;
}

export const DEFAULT_CART_REMINDER_DELAY_MINUTES = 180;

const cartReminderEnvSchema = z.object({
  CART_REMINDERS_ENABLED: z.stringbool().default(true),
  CART_REMINDER_DELAY_MINUTES: z.coerce.number().int().min(15).max(10_080).default(DEFAULT_CART_REMINDER_DELAY_MINUTES),
});

/** Parses the cart reminder configuration. Pure - exported for tests. Invalid values fall back to the defaults. */
export function parseCartReminderConfig(source: Record<string, string>): CartReminderConfig {
  const parsed = cartReminderEnvSchema.safeParse(source);
  if (!parsed.success) {
    logger.error(
      { issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`) },
      'Invalid cart reminder configuration - using the defaults',
    );
    return { enabled: true, delayMinutes: DEFAULT_CART_REMINDER_DELAY_MINUTES };
  }
  return { enabled: parsed.data.CART_REMINDERS_ENABLED, delayMinutes: parsed.data.CART_REMINDER_DELAY_MINUTES };
}

/** The current cart reminder configuration (re-read on every job run, so tests can change it). */
export function getCartReminderConfig(): CartReminderConfig {
  const source = readEnvSource();
  const relevant: Record<string, string> = {};
  for (const name of ['CART_REMINDERS_ENABLED', 'CART_REMINDER_DELAY_MINUTES'] as const) {
    const value = source[name];
    if (value !== undefined) relevant[name] = value;
  }
  return parseCartReminderConfig(relevant);
}
