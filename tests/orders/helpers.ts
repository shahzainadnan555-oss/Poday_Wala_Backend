/**
 * COMMERCE test helpers (cart, checkout, ORDER payments). Used by tests/suppliers, tests/cart, tests/orders.
 */
import { randomBytes } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';

import { prisma, type MediaKind, type Payment, type PaymentMethod, type Refund, type User } from '../../src/lib/db';
import { generateRef } from '../../src/lib/refs';
import { orderPaymentHandler } from '../../src/modules/orders/payment-handler';
import { approveRefund, completeManualRefund, requestRefund } from '../../src/modules/payments/refunds';
import { authHeaders, createUser, getArea, getCity, randomPkMobile } from '../helpers';

/** Creates a media row directly (no file needed for DTO / ownership tests). */
export async function createMediaRow(ownerUserId: string, kind: MediaKind) {
  const isPrivate = kind === 'VERIFICATION_DOC';
  return prisma.mediaAsset.create({
    data: {
      ownerUserId,
      kind,
      visibility: isPrivate ? 'PRIVATE' : 'PUBLIC',
      storageKey: `${randomBytes(16).toString('hex')}.jpg`,
      mimeType: 'image/jpeg',
      size: 1234,
      width: 800,
      height: 600,
      sha256: randomBytes(32).toString('hex'),
    },
  });
}

/** Adds an address for a user in a city (+ area). */
export async function createAddress(userId: string, citySlug = 'islamabad', areaSlug: string | null = citySlug === 'islamabad' ? 'f-7' : 'saddar') {
  const city = await getCity(citySlug);
  const area = areaSlug ? await getArea(citySlug, areaSlug) : null;
  return prisma.address.create({
    data: {
      userId,
      label: 'Home',
      contactName: 'Test Customer',
      contactPhone: randomPkMobile(),
      line1: 'House 7, Street 3',
      cityId: city.id,
      areaId: area?.id ?? null,
      isDefault: true,
    },
  });
}

/** Adds a product to the user's cart through the API. */
export async function addToCart(app: FastifyInstance, user: User, productId: string, quantity: number) {
  const response = await app.inject({ method: 'POST', url: '/api/v1/cart/items', headers: await authHeaders(user), payload: { productId, quantity } });
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

/** Places an order through the API (expects 201). */
export async function checkout(app: FastifyInstance, user: User, addressId: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/orders/checkout',
    headers: { ...(await authHeaders(user)), ...headers },
    payload: { addressId, ...extra },
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json() as {
    orderGroup: { id: string; ref: string; total: number; subtotal: number; deliveryTotal: number; orders: Array<{ id: string; ref: string; total: number; supplier: { id: string } }> };
    payment: { purpose: string; referenceId: string; amount: number };
    excludedItems: unknown[];
  };
}

/** Creates a Payment row as the PAYMENTS slice would (status PENDING). */
export async function createOrderPayment(groupId: string, payerUserId: string, amount: number, method: PaymentMethod = 'JAZZCASH'): Promise<Payment> {
  return prisma.payment.create({
    data: {
      ref: generateRef('PAY'),
      payerUserId,
      purpose: 'ORDER',
      referenceId: groupId,
      amount,
      method,
      provider: method === 'CARD' || method === 'RAAST' ? 'safepay' : method.toLowerCase(),
      status: 'PENDING',
      isSimulated: true,
    },
  });
}

/** Marks a payment SUCCESSFUL and runs the ORDER handler in one transaction (what PAYMENTS does). */
export async function succeedPayment(payment: Payment): Promise<Payment> {
  return prisma.$transaction(async (tx) => {
    const updated = await tx.payment.update({ where: { id: payment.id }, data: { status: 'SUCCESSFUL', paidAt: new Date() } });
    await orderPaymentHandler.onSucceeded(tx, updated);
    return updated;
  });
}

/** Marks a payment FAILED and runs onFailed. */
export async function failPayment(payment: Payment): Promise<Payment> {
  return prisma.$transaction(async (tx) => {
    const updated = await tx.payment.update({ where: { id: payment.id }, data: { status: 'FAILED', failedAt: new Date() } });
    await orderPaymentHandler.onFailed?.(tx, updated);
    return updated;
  });
}

/** Pays an order group end to end (payment row + success callback). */
export async function payGroup(groupId: string, payerUserId: string, amount: number, method: PaymentMethod = 'JAZZCASH'): Promise<Payment> {
  return succeedPayment(await createOrderPayment(groupId, payerUserId, amount, method));
}

/** Finance approves and completes (manual bank refund) an already requested refund - the real PAYMENTS flow. */
export async function completeRequestedRefund(refundId: string): Promise<Refund> {
  const admin = await createUser({ roles: ['ADMIN'], adminPermissions: ['FINANCE'] });
  await approveRefund(refundId, admin.id);
  return completeManualRefund(refundId, admin.id, 'TEST-BANK-REF');
}

/** Requests and completes a refund through the PAYMENTS refunds service (ledger, commissions, onRefunded). */
export async function refundPayment(payment: Payment, amount: number): Promise<Refund> {
  const refund = await requestRefund({ paymentId: payment.id, amount, reason: 'Test refund', requestedByUserId: payment.payerUserId });
  return completeRequestedRefund(refund.id);
}

/** Net balance (credit - debit) of an account for a party across all ledger transactions. */
export async function partyBalance(account: 'SUPPLIER_PAYABLE' | 'PLATFORM_COMMISSION_REVENUE', partyUserId: string | null): Promise<number> {
  const result = await prisma.ledgerEntry.aggregate({ where: { account, partyUserId }, _sum: { debit: true, credit: true } });
  return (result._sum.credit ?? 0) - (result._sum.debit ?? 0);
}

/** Asserts every ledger transaction of a payment balances and returns the entries by account. */
export async function ledgerFor(paymentId: string) {
  const transactions = await prisma.ledgerTransaction.findMany({ where: { paymentId }, include: { entries: true }, orderBy: { createdAt: 'asc' } });
  for (const transaction of transactions) {
    const debit = transaction.entries.reduce((sum, entry) => sum + entry.debit, 0);
    const credit = transaction.entries.reduce((sum, entry) => sum + entry.credit, 0);
    expect(debit, `transaction ${transaction.type} balances`).toBe(credit);
  }
  const sum = (account: string, side: 'debit' | 'credit', type?: string) =>
    transactions
      .filter((transaction) => !type || transaction.type === type)
      .flatMap((transaction) => transaction.entries)
      .filter((entry) => entry.account === account)
      .reduce((total, entry) => total + entry[side], 0);
  return { transactions, sum };
}

/** Waits until `fn` returns true (for post-commit notifications). */
export async function eventually(fn: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Condition not met in time');
}
