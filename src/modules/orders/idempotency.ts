/**
 * Idempotency-Key support for checkout - OWNER: COMMERCE (IdempotencyRecord, ARCHITECTURE.md §3).
 *
 * The key is claimed INSIDE the checkout transaction (INSERT of the IdempotencyRecord is its first
 * statement) and the response is stored in the same transaction, so:
 *   - a concurrent duplicate blocks on the unique index until the first request finishes, then gets a
 *     unique violation and replays the stored response;
 *   - a failed checkout rolls back its record, so the client may retry with the same key;
 *   - the same key with a different request body answers 409 IDEMPOTENCY_KEY_REUSED.
 * Records expire after 24 hours (expired ones are replaced; the expiry job deletes them).
 */
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import { sha256 } from '../../lib/crypto';
import { prisma, type Prisma, type Tx } from '../../lib/db';
import { AppError, badRequest } from '../../lib/errors';

/** IdempotencyRecord.scope of checkout. */
export const CHECKOUT_SCOPE = 'orders.checkout';
/** How long a stored checkout response can be replayed. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/** Reads the optional `Idempotency-Key` header (must be a UUID). */
export function readIdempotencyKey(req: FastifyRequest): string | null {
  const raw = req.headers['idempotency-key'];
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!value) return null;
  if (!z.uuid().safeParse(value).success) {
    throw badRequest('The Idempotency-Key header must be a UUID.', { fields: { 'Idempotency-Key': 'Must be a UUID.' } });
  }
  return value.toLowerCase();
}

function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, inner]) => inner !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${stableStringify(inner)}`).join(',')}}`;
}

/** SHA-256 of the canonical request body. */
export function requestHashOf(body: unknown): string {
  return sha256(stableStringify(body));
}

/** Identity of an idempotent request. */
export interface IdempotencyContext {
  userId: string;
  scope: string;
  key: string;
  requestHash: string;
}

/** Claims the key inside the transaction (blocks concurrent duplicates until this transaction ends). */
export async function claimIdempotencyKey(tx: Tx, ctx: IdempotencyContext, now: Date = new Date()): Promise<void> {
  await tx.idempotencyRecord.deleteMany({ where: { userId: ctx.userId, scope: ctx.scope, key: ctx.key, expiresAt: { lte: now } } });
  await tx.idempotencyRecord.create({
    data: { userId: ctx.userId, scope: ctx.scope, key: ctx.key, requestHash: ctx.requestHash, expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS) },
  });
}

/** Stores the response inside the same transaction. */
export async function storeIdempotentResponse(tx: Tx, ctx: IdempotencyContext, statusCode: number, body: unknown): Promise<void> {
  await tx.idempotencyRecord.update({
    where: { userId_scope_key: { userId: ctx.userId, scope: ctx.scope, key: ctx.key } },
    data: { statusCode, responseBody: JSON.parse(JSON.stringify(body)) as Prisma.InputJsonValue },
  });
}

/** A stored response to replay. */
export interface StoredResponse {
  statusCode: number;
  body: unknown;
}

/** Returns the stored response for this key (409 when the key was used for another request). */
export async function findStoredResponse(ctx: IdempotencyContext, now: Date = new Date()): Promise<StoredResponse | null> {
  const record = await prisma.idempotencyRecord.findUnique({ where: { userId_scope_key: { userId: ctx.userId, scope: ctx.scope, key: ctx.key } } });
  if (!record || record.expiresAt.getTime() <= now.getTime()) return null;
  if (record.requestHash !== ctx.requestHash) {
    throw new AppError('IDEMPOTENCY_KEY_REUSED', 'This request key was already used for a different order. Please try again.', { statusCode: 409 });
  }
  if (record.statusCode === null) {
    throw new AppError('IDEMPOTENCY_IN_PROGRESS', 'Your order is still being placed. Please wait a moment.', { statusCode: 409 });
  }
  return { statusCode: record.statusCode, body: record.responseBody };
}

/** Deletes expired checkout idempotency records (expiry job). */
export async function deleteExpiredIdempotencyRecords(now: Date = new Date()): Promise<number> {
  const result = await prisma.idempotencyRecord.deleteMany({ where: { scope: CHECKOUT_SCOPE, expiresAt: { lte: now } } });
  return result.count;
}
