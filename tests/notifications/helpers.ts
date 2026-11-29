/**
 * ENGAGEMENT test helpers: a fake Expo push client (no network) and push-token factories.
 */
import { randomBytes, randomUUID } from 'node:crypto';

import { prisma } from '../../src/lib/db';
import type { ExpoPushMessage, ExpoPushReceipt, ExpoPushTicket, PushClient } from '../../src/modules/notifications/push-client';

/** A valid-looking Expo push token. */
export function expoToken(): string {
  return `ExponentPushToken[${randomBytes(11).toString('base64url')}]`;
}

/** Creates an active push token row for a user. */
export async function createPushToken(userId: string, options: { token?: string; platform?: 'android' | 'ios'; active?: boolean; lastSeenAt?: Date } = {}) {
  return prisma.pushToken.create({
    data: {
      userId,
      token: options.token ?? expoToken(),
      platform: options.platform ?? 'android',
      active: options.active ?? true,
      ...(options.lastSeenAt ? { lastSeenAt: options.lastSeenAt } : {}),
    },
  });
}

/** Fake Expo client recording every request; tickets and receipts are scripted per test. */
export class FakePushClient implements PushClient {
  readonly sendCalls: ExpoPushMessage[][] = [];
  readonly receiptCalls: string[][] = [];
  /** Ticket for each message (default: ok with a random receipt id). */
  ticketFor: (message: ExpoPushMessage) => ExpoPushTicket = () => ({ status: 'ok', id: randomUUID() });
  /** Receipts by receipt id (missing ids = not ready yet). */
  receipts: Record<string, ExpoPushReceipt> = {};
  /** When set, sendPushNotificationsAsync rejects with it. */
  sendError: Error | null = null;
  receiptsError: Error | null = null;

  async sendPushNotificationsAsync(messages: ExpoPushMessage[]): Promise<ExpoPushTicket[]> {
    this.sendCalls.push(messages);
    if (this.sendError) throw this.sendError;
    return messages.map((message) => this.ticketFor(message));
  }

  async getPushNotificationReceiptsAsync(receiptIds: string[]): Promise<Record<string, ExpoPushReceipt>> {
    this.receiptCalls.push(receiptIds);
    if (this.receiptsError) throw this.receiptsError;
    return Object.fromEntries(receiptIds.flatMap((id) => (this.receipts[id] ? [[id, this.receipts[id]]] : [])));
  }

  /** Every message sent so far. */
  get messages(): ExpoPushMessage[] {
    return this.sendCalls.flat();
  }
}
