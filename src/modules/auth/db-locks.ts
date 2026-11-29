/**
 * Row and advisory locks used by the auth flows - OWNER: AUTH.
 *
 * Codes are verified under `SELECT ... FOR UPDATE` so concurrent attempts are serialised (single use,
 * exact attempt counting). Rate-limit checks + inserts for one phone/email run under a transaction-scoped
 * advisory lock so parallel requests cannot slip past the limits.
 */
import { Prisma, type Tx } from '../../lib/db';

/** Tables locked by the auth flows (fixed list - never user input). */
export type LockableTable = 'OtpRequest' | 'EmailToken' | 'User';

/** Locks one row until the transaction ends. Returns false when the row does not exist. */
export async function lockRowForUpdate(tx: Tx, table: LockableTable, id: string): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM ${Prisma.raw(`"${table}"`)} WHERE id = ${id}::uuid FOR UPDATE`;
  return rows.length > 0;
}

/** Takes a transaction-scoped advisory lock on an arbitrary key (released at commit/rollback). */
export async function advisoryXactLock(tx: Tx, key: string): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text AS locked`;
}
