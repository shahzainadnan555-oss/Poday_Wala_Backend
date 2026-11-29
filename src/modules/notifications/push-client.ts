/**
 * Expo Push Service client - OWNER: ENGAGEMENT.
 *
 * Wraps `expo-server-sdk` 8 (docs/integrations/messaging.md §4.3): one message per token, chunks of at
 * most 100 messages per send request and 300 receipt ids per receipt request. The SDK retries HTTP 429
 * only and has no request timeout, so every call here is bounded by {@link PUSH_REQUEST_TIMEOUT_MS}.
 *
 * Tests inject a fake client with {@link setPushClientForTests}; without one, tests never reach the
 * network (getPushClient() returns null under NODE_ENV=test).
 */
import { Expo, type ExpoPushMessage, type ExpoPushReceipt, type ExpoPushTicket } from 'expo-server-sdk';

import { env } from '../../config/env';
import { getPushConfig } from './config';

export type { ExpoPushMessage, ExpoPushReceipt, ExpoPushTicket };

/** The part of the Expo SDK client we use (a fake implements it in tests). */
export interface PushClient {
  sendPushNotificationsAsync(messages: ExpoPushMessage[]): Promise<ExpoPushTicket[]>;
  getPushNotificationReceiptsAsync(receiptIds: string[]): Promise<Record<string, ExpoPushReceipt>>;
}

/** Messages per send request (Expo limit). */
export const PUSH_SEND_CHUNK_SIZE = Expo.pushNotificationChunkSizeLimit;
/** Receipt ids per receipt request (expo-server-sdk limit). */
export const PUSH_RECEIPT_CHUNK_SIZE = Expo.pushNotificationReceiptChunkSizeLimit;
/** Upper bound for one Expo HTTP call (the SDK itself has no timeout). */
export const PUSH_REQUEST_TIMEOUT_MS = 15_000;

/** True for a syntactically valid Expo push token (ExponentPushToken[…], ExpoPushToken[…]). */
export function isExpoPushToken(token: unknown): token is string {
  return Expo.isExpoPushToken(token);
}

let override: { client: PushClient | null } | null = null;
let shared: { accessToken: string | null; client: Expo } | null = null;

/**
 * The push client, or null when push is disabled (PUSH_NOTIFICATIONS_ENABLED=false, or tests without
 * an injected client).
 */
export function getPushClient(): PushClient | null {
  if (override) return override.client;
  if (env.isTest) return null;
  const config = getPushConfig();
  if (!config.enabled) return null;
  if (!shared || shared.accessToken !== config.accessToken) {
    shared = {
      accessToken: config.accessToken,
      client: new Expo({ maxConcurrentRequests: 4, ...(config.accessToken ? { accessToken: config.accessToken } : {}) }),
    };
  }
  return shared.client;
}

/** Tests: use `client` (null = push disabled) until {@link resetPushClientForTests}. */
export function setPushClientForTests(client: PushClient | null): void {
  override = { client };
}

/** Tests: back to the default behaviour. */
export function resetPushClientForTests(): void {
  override = null;
}

/** Rejects with a TIMEOUT error when `promise` does not settle within `ms` (the request itself keeps running). */
export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${label} timed out after ${ms} ms`), { code: 'TIMEOUT' })), ms);
    timer.unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Splits `items` into chunks of at most `size`. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}
