/**
 * Push token request schemas - OWNER: ENGAGEMENT.
 */
import { z } from 'zod';

import { isExpoPushToken } from '../notifications/push-client';

export const PUSH_TOKEN_MESSAGE = 'This is not a valid Expo push token.';

/** An Expo push token: ExponentPushToken[…] / ExpoPushToken[…] (what getExpoPushTokenAsync returns). */
export const zExpoPushToken = z
  .string()
  .trim()
  .min(10, PUSH_TOKEN_MESSAGE)
  .max(200, PUSH_TOKEN_MESSAGE)
  .refine((value) => /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]{8,160}\]$/.test(value) && isExpoPushToken(value), { message: PUSH_TOKEN_MESSAGE });

/** POST /me/push-tokens */
export const registerPushTokenBody = z.object({
  token: zExpoPushToken,
  /** Expo push tokens exist only on Android and iOS (web cannot receive Expo push). */
  platform: z
    .string()
    .trim()
    .toLowerCase()
    .pipe(z.enum(['android', 'ios'], { message: 'Push notifications are available on Android and iOS only.' })),
  /** Stable id of the installation/device chosen by the app (optional). */
  deviceId: z
    .string()
    .trim()
    .max(200)
    .optional()
    .transform((value) => (value ? value : undefined)),
});

/** DELETE /me/push-tokens/:token */
export const pushTokenParams = z.object({
  token: z.string().trim().min(1).max(256),
});
