/**
 * Single-vendor house rate (docs/SINGLE_VENDOR_PLAN.md §1.8): every sale resolves to a fixed 100% "house rate",
 * so a captured order or booking posts the whole amount to PLATFORM_COMMISSION_REVENUE ("Sales revenue") and no
 * *_PAYABLE entry; the ledger balances and a refund reversal balances too.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { computeCommission, HOUSE_RATE_BPS, resolveCommission, resolveCommissionRateBps } from '../../src/modules/finance/commission';
import { getTrialBalance, postLedgerTransaction } from '../../src/modules/finance/ledger';
import { captureEntries } from '../../src/modules/projects/payments';
import { buildTestApp, createHouse, createProduct, createUser, resetDb } from '../helpers';
import { addToCart, checkout, createAddress, ledgerFor, payGroup, refundPayment } from '../orders/helpers';

describe('house rate (single-vendor)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
  });

  it('resolves 10,000 bps for products and services, whatever the rules say', async () => {
    await prisma.commissionRule.create({ data: { name: 'Old default', scope: 'DEFAULT_PRODUCT', rateBps: 700, active: true } });
    expect(HOUSE_RATE_BPS).toBe(10_000);
    expect(await resolveCommission({ kind: 'PRODUCT' })).toEqual({ rateBps: 10_000, source: 'HOUSE', ruleId: null, ruleName: null });
    expect(await resolveCommissionRateBps({ kind: 'SERVICE', professionalId: null })).toBe(10_000);
    expect(computeCommission(12_345, HOUSE_RATE_BPS)).toEqual({ grossAmount: 12_345, rateBps: 10_000, commissionAmount: 12_345, netAmount: 0 });
  });

  it('an order capture posts no SUPPLIER_PAYABLE, the ledger balances, and a refund reversal balances', async () => {
    const house = await createHouse();
    const customer = await createUser({ phoneVerified: true });
    const product = await createProduct({ supplierId: house.storeId, price: 4000 });
    await addToCart(app, customer, product.id, 2);
    const address = await createAddress(customer.id);
    const placed = await checkout(app, customer, address.id);
    const payment = await payGroup(placed.orderGroup.id, customer.id, placed.payment.amount);

    const order = await prisma.order.findFirstOrThrow({ where: { groupId: placed.orderGroup.id } });
    expect(order.commissionRateBps).toBe(10_000);
    const captured = await ledgerFor(payment.id);
    expect(captured.sum('SUPPLIER_PAYABLE', 'credit')).toBe(0);
    expect(captured.sum('PROFESSIONAL_PAYABLE', 'credit')).toBe(0);
    expect(captured.sum('PLATFORM_COMMISSION_REVENUE', 'credit', 'PAYMENT_CAPTURE')).toBe(payment.amount);
    expect((await getTrialBalance()).balanced).toBe(true);

    await refundPayment(payment, 3000);
    const refunded = await ledgerFor(payment.id);
    expect(refunded.sum('SUPPLIER_PAYABLE', 'debit')).toBe(0);
    expect(refunded.transactions.some((transaction) => transaction.type === 'REFUND')).toBe(true);
    expect((await getTrialBalance()).balanced).toBe(true);
    expect(await prisma.ledgerEntry.count({ where: { account: { in: ['SUPPLIER_PAYABLE', 'PROFESSIONAL_PAYABLE'] } } })).toBe(0);
  });

  it('a booking / milestone capture at the house rate posts no PROFESSIONAL_PAYABLE and balances', async () => {
    const house = await createHouse();
    const rate = await resolveCommissionRateBps({ kind: 'SERVICE', professionalId: house.teamProfileId });
    const { entries, commission } = captureEntries(50_000, 50_000, rate, house.userId);
    expect(commission.netAmount).toBe(0);
    expect(entries.map((entry) => entry.account)).not.toContain('PROFESSIONAL_PAYABLE');
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account: 'GATEWAY_CLEARING', debit: 50_000 }),
        expect.objectContaining({ account: 'PLATFORM_COMMISSION_REVENUE', credit: 50_000 }),
      ]),
    );
    // A platform discount on a booking reduces sales revenue, still without any payable.
    const discounted = captureEntries(50_000, 45_000, rate, house.userId);
    expect(discounted.entries.map((entry) => entry.account)).not.toContain('PROFESSIONAL_PAYABLE');
    await prisma.$transaction(async (tx) => {
      await postLedgerTransaction(tx, { type: 'PAYMENT_CAPTURE', description: 'House booking capture', entries });
      await postLedgerTransaction(tx, { type: 'PAYMENT_CAPTURE', description: 'House booking capture (discounted)', entries: discounted.entries });
    });
    expect((await getTrialBalance()).balanced).toBe(true);
  });
});
