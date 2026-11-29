/**
 * Typed in-process event bus for decoupling modules (e.g. "after a payment succeeds, notify ...").
 *
 *   on('media.uploaded', async ({ mediaId }) => { ... });
 *   emit('media.uploaded', { mediaId, ownerUserId, kind });   // fire-and-forget, never throws
 *   await emitAsync('auth.allSessionsRevoked', { userId, reason });   // waits for handlers, never throws
 *
 * Add your module's events with declaration merging (in your own module file):
 *
 *   declare module '../../lib/events' {
 *     interface AppEvents { 'order.paid': { orderGroupId: string; customerId: string } }
 *   }
 *
 * Events are in-process only (not durable, not shared between API instances). Anything that must
 * survive a crash belongs in the database (e.g. a status column processed by a job).
 */
import type { MediaKind, NotificationCategory } from './db';
import { logger } from './logger';

/** Event name → payload. Extend with declaration merging. */
export interface AppEvents {
  'media.uploaded': { mediaId: string; ownerUserId: string; kind: MediaKind };
  'media.deleted': { mediaId: string; ownerUserId: string; kind: MediaKind };
  /** A session family was revoked (logout, password reset, admin action, refresh-token reuse). */
  'auth.sessionRevoked': { userId: string; sessionId: string; familyId: string; reason: string };
  'auth.allSessionsRevoked': { userId: string; reason: string; exceptSessionId?: string | null };
  /** A rotated refresh token was presented again - possible token theft; the family was revoked. */
  'auth.refreshTokenReused': { userId: string; familyId: string; sessionId: string };
  'notification.created': { notificationId: string; userId: string; type: string; category: NotificationCategory };
}

/** A known event name. */
export type AppEventName = keyof AppEvents;
/** Handler for event `K`. */
export type AppEventHandler<K extends AppEventName> = (payload: AppEvents[K]) => void | Promise<void>;

type AnyHandler = (payload: unknown) => void | Promise<void>;
const handlers = new Map<string, Set<AnyHandler>>();

/** Subscribes to an event. Returns an unsubscribe function. */
export function on<K extends AppEventName>(event: K, handler: AppEventHandler<K>): () => void {
  let set = handlers.get(event);
  if (!set) {
    set = new Set();
    handlers.set(event, set);
  }
  set.add(handler as AnyHandler);
  return () => off(event, handler);
}

/** Subscribes to the next occurrence of an event only. */
export function once<K extends AppEventName>(event: K, handler: AppEventHandler<K>): () => void {
  const wrapper: AppEventHandler<K> = (payload) => {
    off(event, wrapper);
    return handler(payload);
  };
  return on(event, wrapper);
}

/** Removes a handler. */
export function off<K extends AppEventName>(event: K, handler: AppEventHandler<K>): void {
  handlers.get(event)?.delete(handler as AnyHandler);
}

async function runHandler(event: string, handler: AnyHandler, payload: unknown): Promise<void> {
  try {
    await handler(payload);
  } catch (error) {
    logger.error({ err: error, event }, 'Event handler failed');
  }
}

/** Emits an event asynchronously (handlers run after the current tick). Never throws. */
export function emit<K extends AppEventName>(event: K, payload: AppEvents[K]): void {
  const set = handlers.get(event);
  if (!set || set.size === 0) return;
  for (const handler of [...set]) {
    setImmediate(() => void runHandler(event, handler, payload));
  }
}

/** Emits an event and waits for every handler to finish. Handler errors are logged, never thrown. */
export async function emitAsync<K extends AppEventName>(event: K, payload: AppEvents[K]): Promise<void> {
  const set = handlers.get(event);
  if (!set || set.size === 0) return;
  await Promise.all([...set].map((handler) => runHandler(event, handler, payload)));
}

/** Number of handlers for an event. */
export function listenerCount(event: AppEventName): number {
  return handlers.get(event)?.size ?? 0;
}

/** Removes every handler (tests only). */
export function removeAllListeners(): void {
  handlers.clear();
}
