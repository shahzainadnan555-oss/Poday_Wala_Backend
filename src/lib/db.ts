/**
 * Database access - the ONLY place that imports the generated Prisma client (ARCHITECTURE.md §1).
 *
 *   import { prisma, Prisma, type Tx, type User, Role, PaymentStatus } from '../../lib/db';
 *
 * Re-exports: `Prisma` (namespace: input types, errors, JsonNull, sql, ...), `PrismaClient`, every enum
 * (as value object + type, e.g. `Role.ADMIN` / `type Role`) and every model type (e.g. `type Payment`).
 */
import { PrismaPg } from '@prisma/adapter-pg';

import { env } from '../config/env';
import { PrismaClient, Prisma } from '../generated/prisma/client';
import { logger } from './logger';

export * from '../generated/prisma/client';

/** A Prisma interactive-transaction client (`prisma.$transaction(async (tx) => ...)`). */
export type Tx = Prisma.TransactionClient;

function createPrismaClient() {
  const adapter = new PrismaPg(
    { connectionString: env.DATABASE_URL, max: env.DATABASE_POOL_MAX },
    { onPoolError: (error) => logger.error({ err: error }, 'PostgreSQL pool error') },
  );
  const client = new PrismaClient({
    adapter,
    log: [{ emit: 'event', level: 'warn' }],
  });
  client.$on('warn', (event) => logger.warn({ prisma: event }, 'Prisma warning'));
  return client;
}

/** The type of the shared {@link prisma} client. */
export type PrismaClientInstance = ReturnType<typeof createPrismaClient>;

/** Either the shared client or a transaction client - accept this in services that may run inside a tx. */
export type Db = PrismaClientInstance | Tx;

const globalForPrisma = globalThis as typeof globalThis & { __podayWalaPrisma?: PrismaClientInstance };

/**
 * The shared Prisma client (one pool per process). Cached on `globalThis` outside production so module
 * re-evaluation (tests, watch mode) does not open extra connection pools.
 */
export const prisma: PrismaClientInstance = globalForPrisma.__podayWalaPrisma ?? createPrismaClient();
if (!env.isProduction) globalForPrisma.__podayWalaPrisma = prisma;

/** Prisma error helpers. */
export function isPrismaError(error: unknown, code?: string): error is Prisma.PrismaClientKnownRequestError {
  return error instanceof Prisma.PrismaClientKnownRequestError && (code === undefined || error.code === code);
}

/** True for a unique-constraint violation (P2002), optionally on a given field. */
export function isUniqueViolation(error: unknown, field?: string): boolean {
  if (!isPrismaError(error, 'P2002')) return false;
  if (!field) return true;
  return uniqueViolationFields(error).includes(field);
}

/**
 * Fields involved in a P2002 unique violation. Handles the classic `meta.target` shape and the
 * driver-adapter shapes: `constraint.fields`, or `constraint.index` = "<Table>_<field>_<field>_key"
 * (Prisma's default index naming; our field names are camelCase, so "_" separates fields).
 */
export function uniqueViolationFields(error: Prisma.PrismaClientKnownRequestError): string[] {
  const meta = (error.meta ?? {}) as Record<string, unknown>;
  const target = meta.target;
  if (Array.isArray(target)) return target.map(String);
  if (typeof target === 'string') return [target];
  const cause = (meta.driverAdapterError as { cause?: { constraint?: { fields?: unknown; index?: unknown }; table?: unknown } } | undefined)?.cause;
  const fields = cause?.constraint?.fields;
  if (Array.isArray(fields)) return fields.map((f) => String(f).replace(/^"|"$/g, ''));
  const index = cause?.constraint?.index;
  if (typeof index !== 'string') return [];
  const table = typeof cause?.table === 'string' ? cause.table : typeof meta.modelName === 'string' ? meta.modelName : null;
  if (table && index.startsWith(`${table}_`) && index.endsWith('_key')) {
    return index.slice(table.length + 1, -'_key'.length).split('_').filter(Boolean);
  }
  return [index];
}
