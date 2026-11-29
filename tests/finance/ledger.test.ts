import { beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { getAccountBalance, LedgerError, postLedgerTransaction, type LedgerEntryInput } from '../../src/modules/finance/ledger';
import { createSupplier, resetDb } from '../helpers';

describe('double-entry ledger', () => {
  let supplierUserId: string;

  beforeEach(async () => {
    await resetDb();
    supplierUserId = (await createSupplier()).user.id;
  });

  const capture = (): LedgerEntryInput[] => [
    { account: 'GATEWAY_CLEARING', debit: 10_000 },
    { account: 'SUPPLIER_PAYABLE', credit: 9_300, partyUserId: supplierUserId },
    { account: 'PLATFORM_COMMISSION_REVENUE', credit: 700 },
  ];

  it('posts a balanced transaction with its entries', async () => {
    const txn = await postLedgerTransaction(prisma, { type: 'PAYMENT_CAPTURE', description: 'Order PW-ORD-TEST01', entries: capture() });
    expect(txn.entries).toHaveLength(3);
    const debits = txn.entries.reduce((sum, e) => sum + e.debit, 0);
    const credits = txn.entries.reduce((sum, e) => sum + e.credit, 0);
    expect(debits).toBe(10_000);
    expect(credits).toBe(10_000);
    expect(await getAccountBalance('SUPPLIER_PAYABLE', { partyUserId: supplierUserId })).toEqual({ debit: 0, credit: 9_300, balance: -9_300 });
    expect((await getAccountBalance('PLATFORM_COMMISSION_REVENUE')).credit).toBe(700);
  });

  it.each<[string, LedgerEntryInput[]]>([
    ['unbalanced', [{ account: 'GATEWAY_CLEARING', debit: 10_000 }, { account: 'PLATFORM_COMMISSION_REVENUE', credit: 9_999 }]],
    ['single entry', [{ account: 'GATEWAY_CLEARING', debit: 100 }]],
    ['negative amount', [{ account: 'GATEWAY_CLEARING', debit: -100 }, { account: 'PLATFORM_COMMISSION_REVENUE', credit: -100 }]],
    ['fractional rupees', [{ account: 'GATEWAY_CLEARING', debit: 100.5 }, { account: 'PLATFORM_COMMISSION_REVENUE', credit: 100.5 }]],
    ['two-sided line', [{ account: 'GATEWAY_CLEARING', debit: 100, credit: 100 }, { account: 'PLATFORM_COMMISSION_REVENUE', credit: 0, debit: 0 }]],
    ['zero line', [{ account: 'GATEWAY_CLEARING', debit: 100 }, { account: 'PLATFORM_COMMISSION_REVENUE', credit: 100 }, { account: 'CUSTOMER_REFUNDS' }]],
    ['payable without party', [{ account: 'GATEWAY_CLEARING', debit: 100 }, { account: 'PROFESSIONAL_PAYABLE', credit: 100 }]],
  ])('rejects %s postings and writes nothing', async (_label, entries) => {
    await expect(postLedgerTransaction(prisma, { type: 'ADJUSTMENT', description: 'bad', entries })).rejects.toBeInstanceOf(LedgerError);
    expect(await prisma.ledgerTransaction.count()).toBe(0);
    expect(await prisma.ledgerEntry.count()).toBe(0);
  });

  it('requires a description', async () => {
    await expect(postLedgerTransaction(prisma, { type: 'ADJUSTMENT', description: '  ', entries: capture() })).rejects.toBeInstanceOf(LedgerError);
  });

  it('is part of the caller transaction (rolled back together)', async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        await postLedgerTransaction(tx, { type: 'PAYMENT_CAPTURE', description: 'rolled back', entries: capture() });
        throw new Error('later failure');
      }),
    ).rejects.toThrow('later failure');
    expect(await prisma.ledgerTransaction.count()).toBe(0);
  });
});
