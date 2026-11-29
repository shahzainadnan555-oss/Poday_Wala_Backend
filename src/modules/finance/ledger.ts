/**
 * Double-entry ledger - cross-module contract (ARCHITECTURE.md §4 "Double-entry ledger", §5). OWNER: PAYMENTS.
 *
 *   await postLedgerTransaction(tx, {
 *     type: 'PAYMENT_CAPTURE', paymentId: payment.id, description: `Order ${group.ref}`,
 *     entries: [
 *       { account: 'GATEWAY_CLEARING', debit: 10_000 },
 *       { account: 'SUPPLIER_PAYABLE', credit: 9_300, partyUserId: supplierUserId },
 *       { account: 'PLATFORM_COMMISSION_REVENUE', credit: 700 },
 *     ],
 *   });
 *
 * Rules enforced here (violations throw LedgerError → 500, they are programming errors):
 * - at least two entries; every amount is a non-negative whole number of rupees;
 * - each entry is one-sided (exactly one of debit / credit is > 0);
 * - Σ debit = Σ credit (> 0);
 * - PROFESSIONAL_PAYABLE / SUPPLIER_PAYABLE entries name the party (partyUserId).
 * Platform revenue accounts hold only what Poday Wala earns - never the gross order/project value.
 */
import { prisma, type Db, type LedgerAccount, type LedgerTxnType } from '../../lib/db';

/** One ledger line. */
export interface LedgerEntryInput {
  account: LedgerAccount;
  debit?: number;
  credit?: number;
  partyUserId?: string | null;
}

/** Input of {@link postLedgerTransaction}. */
export interface PostLedgerTransactionInput {
  type: LedgerTxnType;
  description: string;
  paymentId?: string | null;
  refundId?: string | null;
  settlementId?: string | null;
  occurredAt?: Date;
  entries: readonly LedgerEntryInput[];
}

/** An invalid ledger posting (unbalanced, negative, fractional, ...). */
export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

const PARTY_ACCOUNTS: ReadonlySet<LedgerAccount> = new Set<LedgerAccount>(['PROFESSIONAL_PAYABLE', 'SUPPLIER_PAYABLE']);

/** Validates entries and returns the totals. Throws {@link LedgerError}. */
export function validateLedgerEntries(entries: readonly LedgerEntryInput[]): { totalDebit: number; totalCredit: number } {
  if (!Array.isArray(entries) || entries.length < 2) throw new LedgerError('A ledger transaction needs at least two entries');
  let totalDebit = 0;
  let totalCredit = 0;
  entries.forEach((entry, index) => {
    const debit = entry.debit ?? 0;
    const credit = entry.credit ?? 0;
    for (const [label, value] of [
      ['debit', debit],
      ['credit', credit],
    ] as const) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new LedgerError(`Entry ${index} (${entry.account}): ${label} must be a non-negative whole number of rupees (got ${String(value)})`);
      }
    }
    if ((debit > 0) === (credit > 0)) {
      throw new LedgerError(`Entry ${index} (${entry.account}) must have exactly one of debit or credit greater than zero`);
    }
    if (PARTY_ACCOUNTS.has(entry.account) && !entry.partyUserId) {
      throw new LedgerError(`Entry ${index} (${entry.account}) must name the party (partyUserId)`);
    }
    totalDebit += debit;
    totalCredit += credit;
  });
  if (!Number.isSafeInteger(totalDebit) || !Number.isSafeInteger(totalCredit)) throw new LedgerError('Ledger totals overflow');
  if (totalDebit !== totalCredit) {
    throw new LedgerError(`Unbalanced ledger transaction: debits ${totalDebit} ≠ credits ${totalCredit}`);
  }
  return { totalDebit, totalCredit };
}

/**
 * Validates and writes a balanced ledger transaction with its entries. Call it with the transaction
 * client of the business operation it records (e.g. inside a purpose handler's onSucceeded).
 */
export async function postLedgerTransaction(tx: Db, input: PostLedgerTransactionInput) {
  const description = input.description?.trim();
  if (!description) throw new LedgerError('A ledger transaction needs a description');
  validateLedgerEntries(input.entries);
  return tx.ledgerTransaction.create({
    data: {
      type: input.type,
      description,
      paymentId: input.paymentId ?? null,
      refundId: input.refundId ?? null,
      settlementId: input.settlementId ?? null,
      ...(input.occurredAt ? { occurredAt: input.occurredAt } : {}),
      entries: {
        create: input.entries.map((entry) => ({
          account: entry.account,
          debit: entry.debit ?? 0,
          credit: entry.credit ?? 0,
          partyUserId: entry.partyUserId ?? null,
        })),
      },
    },
    include: { entries: true },
  });
}

/** Sum of debits and credits of an account (optionally for one party). `balance` = debit − credit. */
export async function getAccountBalance(
  account: LedgerAccount,
  options: { partyUserId?: string; db?: Db } = {},
): Promise<{ debit: number; credit: number; balance: number }> {
  const db = options.db ?? prisma;
  const result = await db.ledgerEntry.aggregate({
    where: { account, ...(options.partyUserId ? { partyUserId: options.partyUserId } : {}) },
    _sum: { debit: true, credit: true },
  });
  const debit = result._sum.debit ?? 0;
  const credit = result._sum.credit ?? 0;
  return { debit, credit, balance: debit - credit };
}

/** Balance of one account (optionally per party). `balance` = debit − credit. */
export interface AccountBalance {
  account: LedgerAccount;
  partyUserId: string | null;
  debit: number;
  credit: number;
  balance: number;
}

/**
 * Balances of every account (or of one party's accounts), optionally for transactions in [from, to).
 * `byParty` splits payable accounts per party.
 */
export async function getAccountBalances(
  options: { partyUserId?: string; from?: Date; to?: Date; byParty?: boolean; db?: Db } = {},
): Promise<AccountBalance[]> {
  const db = options.db ?? prisma;
  const occurredAt = options.from || options.to ? { ...(options.from ? { gte: options.from } : {}), ...(options.to ? { lt: options.to } : {}) } : undefined;
  const rows = await db.ledgerEntry.groupBy({
    by: options.byParty || options.partyUserId ? ['account', 'partyUserId'] : ['account'],
    where: {
      ...(options.partyUserId ? { partyUserId: options.partyUserId } : {}),
      ...(occurredAt ? { transaction: { occurredAt } } : {}),
    },
    _sum: { debit: true, credit: true },
    orderBy: { account: 'asc' },
  });
  return rows.map((row) => {
    const debit = row._sum?.debit ?? 0;
    const credit = row._sum?.credit ?? 0;
    return { account: row.account, partyUserId: 'partyUserId' in row ? ((row as { partyUserId: string | null }).partyUserId ?? null) : null, debit, credit, balance: debit - credit };
  });
}

/** Σdebit and Σcredit over all entries (must always be equal). */
export async function getTrialBalance(db: Db = prisma): Promise<{ debit: number; credit: number; balanced: boolean }> {
  const result = await db.ledgerEntry.aggregate({ _sum: { debit: true, credit: true } });
  const debit = result._sum.debit ?? 0;
  const credit = result._sum.credit ?? 0;
  return { debit, credit, balanced: debit === credit };
}
