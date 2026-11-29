/**
 * Development outbox - OWNER: AUTH.
 *
 * The "console" SMS / email providers (development only, ARCHITECTURE.md §2 rule 4) print each message
 * to the API log AND keep the last messages in memory so automated tests can read the codes that were
 * "sent". Nothing is recorded in production (the console providers cannot even be selected there).
 */
import { env } from '../../config/env';

/** A message captured by a console provider. */
export interface DevOutboxMessage {
  channel: 'sms' | 'email';
  to: string;
  subject?: string;
  /** SMS text, or the plain-text part of an email. */
  body: string;
  html?: string;
  at: Date;
}

const MAX_MESSAGES = 200;
const outbox: DevOutboxMessage[] = [];

/** Records a message sent through a console provider (ignored in production). */
export function recordDevMessage(message: Omit<DevOutboxMessage, 'at'>): void {
  if (env.isProduction) return;
  outbox.push({ ...message, at: new Date() });
  if (outbox.length > MAX_MESSAGES) outbox.splice(0, outbox.length - MAX_MESSAGES);
}

/** Messages captured by the console providers (oldest first). Always empty in production. */
export function getDevOutbox(): readonly DevOutboxMessage[] {
  return outbox;
}

/** The most recent captured message to `to` on a channel. */
export function lastDevMessageTo(channel: DevOutboxMessage['channel'], to: string): DevOutboxMessage | undefined {
  const target = to.trim().toLowerCase();
  for (let i = outbox.length - 1; i >= 0; i -= 1) {
    const message = outbox[i];
    if (message && message.channel === channel && message.to.toLowerCase() === target) return message;
  }
  return undefined;
}

/** Clears the outbox (tests). */
export function clearDevOutbox(): void {
  outbox.length = 0;
}
