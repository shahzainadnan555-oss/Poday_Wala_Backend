/**
 * Idempotency-Key handling (ARCHITECTURE.md §3): the same key + same user + same scope returns the original
 * response instead of doing the work twice. A different request body with the same key → 409. A request still
 * in flight → 409 (retry shortly). Only successful responses are stored; a failed attempt frees the key.
 */
import { createHash } from 'node:crypto';

import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import { isUniqueViolation, prisma, type Prisma } from '../../lib/db';
import { AppError, badRequest } from '../../lib/errors';

const KEY_SCHEMA = z.uuid();
const TTL_MS = 24 * 3_600_000;
const STALE_IN_FLIGHT_MS = 2 * 60_000;

/** Reads and validates the Idempotency-Key header (uuid). Returns null when absent. */
export function idempotencyKeyFrom(req: FastifyRequest): string | null {
  const raw = req.headers['idempotency-key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value === '') return null;
  const parsed = KEY_SCHEMA.safeParse(value.trim());
  if (!parsed.success) throw badRequest('Idempotency-Key must be a UUID.', { fields: { 'Idempotency-Key': 'Must be a UUID.' } });
  return parsed.data.toLowerCase();
}

/** SHA-256 of a canonical JSON (sorted keys) of the request. */
export function requestHash(value: unknown): string {
  const canonical = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canonical);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v as Record<string, unknown>)
          .sort()
          .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return createHash('sha256').update(JSON.stringify(canonical(value) ?? null)).digest('hex');
}

/** A stored or fresh response. */
export interface IdempotentResponse<T> {
  statusCode: number;
  body: T;
  replayed: boolean;
}

/**
 * Runs `work` once per (user, scope, key). Without a key it just runs `work`.
 */
export async function withIdempotency<T>(
  input: { key: string | null; userId: string; scope: string; request: unknown },
  work: () => Promise<{ statusCode: number; body: T }>,
): Promise<IdempotentResponse<T>> {
  if (!input.key) return { ...(await work()), replayed: false };
  const hash = requestHash(input.request);
  const where = { userId_scope_key: { userId: input.userId, scope: input.scope, key: input.key } };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await prisma.idempotencyRecord.create({
        data: { key: input.key, userId: input.userId, scope: input.scope, requestHash: hash, expiresAt: new Date(Date.now() + TTL_MS) },
      });
      break;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const existing = await prisma.idempotencyRecord.findUnique({ where });
      if (!existing) continue;
      const stale = existing.statusCode === null && Date.now() - existing.updatedAt.getTime() > STALE_IN_FLIGHT_MS;
      if (existing.expiresAt.getTime() < Date.now() || stale) {
        await prisma.idempotencyRecord.deleteMany({ where: { id: existing.id, updatedAt: existing.updatedAt } });
        continue;
      }
      if (existing.requestHash !== hash) {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', 'This request was already sent with different details. Please start again.', { statusCode: 409 });
      }
      if (existing.statusCode === null) {
        throw new AppError('IDEMPOTENCY_IN_PROGRESS', 'Your request is still being processed. Please wait a moment.', { statusCode: 409 });
      }
      return { statusCode: existing.statusCode, body: existing.responseBody as T, replayed: true };
    }
  }
  try {
    const result = await work();
    await prisma.idempotencyRecord.update({ where, data: { statusCode: result.statusCode, responseBody: result.body as Prisma.InputJsonValue } });
    return { ...result, replayed: false };
  } catch (error) {
    await prisma.idempotencyRecord.deleteMany({ where: { userId: input.userId, scope: input.scope, key: input.key, statusCode: null } }).catch(() => undefined);
    throw error;
  }
}
