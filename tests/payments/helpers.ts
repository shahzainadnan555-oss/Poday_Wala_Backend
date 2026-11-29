/**
 * Helpers for the PAYMENTS slice tests (tests/payments, tests/finance, tests/subscriptions, tests/promotions).
 *
 * - A controllable fake purpose handler (registered on MILESTONE after removing any real one) whose entities
 *   live in memory: amount, payable/paid state, optional professional party (creates CommissionRecords and a
 *   capture ledger like a marketplace purpose would), call counters and an optional failure switch.
 * - HTTP helpers for creating payments and pressing TEST MODE simulator buttons.
 */
import { randomUUID } from 'node:crypto';

import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { expect } from 'vitest';

import { prisma, type Payment, type PaymentMethod, type PaymentPurpose } from '../../src/lib/db';
import { conflict, notFound } from '../../src/lib/errors';
import { computeCommission } from '../../src/modules/finance/commission';
import { postLedgerTransaction } from '../../src/modules/finance/ledger';
import { signPageToken } from '../../src/modules/payments/config';
import { registerPaymentPurpose, unregisterPaymentPurposeForTests, type PaymentPurposeHandler } from '../../src/modules/payments/registry';
import { authHeaders } from '../helpers';

export const TEST_PURPOSE: PaymentPurpose = 'MILESTONE';

/** A fake payable entity. */
export interface FakeEntity {
  id: string;
  userId: string;
  amount: number;
  payable: boolean;
  /** When set, onSucceeded books the payment like a marketplace purpose (commission 10%). */
  professionalUserId?: string;
  succeeded: number;
  failed: number;
  refunded: number;
  failOnSuccess?: boolean;
  discountEligible?: boolean;
}

export const entities = new Map<string, FakeEntity>();

export const fakeHandler: PaymentPurposeHandler = {
  async resolvePayable({ referenceId, userId }) {
    const entity = entities.get(referenceId);
    if (!entity || entity.userId !== userId) throw notFound('Milestone not found.');
    if (!entity.payable) throw conflict('Already paid.');
    return { amount: entity.amount, description: `Test milestone ${referenceId.slice(0, 8)}`, ...(entity.discountEligible ? { discountEligible: true } : {}) };
  },
  async onSucceeded(tx, payment) {
    const entity = entities.get(payment.referenceId);
    if (!entity) return;
    if (entity.failOnSuccess) throw new Error('Simulated handler failure');
    entity.succeeded += 1;
    entity.payable = false;
    if (entity.professionalUserId) {
      const split = computeCommission(payment.amount, 1000);
      await tx.commissionRecord.create({
        data: { kind: 'SERVICE', paymentId: payment.id, partyUserId: entity.professionalUserId, grossAmount: split.grossAmount, rateBps: 1000, commissionAmount: split.commissionAmount, netAmount: split.netAmount, status: 'PENDING' },
      });
      await postLedgerTransaction(tx, {
        type: 'PAYMENT_CAPTURE',
        paymentId: payment.id,
        description: `Test capture ${payment.ref}`,
        entries: [
          { account: 'GATEWAY_CLEARING', debit: payment.amount },
          { account: 'PROFESSIONAL_PAYABLE', credit: split.netAmount, partyUserId: entity.professionalUserId },
          { account: 'PLATFORM_COMMISSION_REVENUE', credit: split.commissionAmount },
        ],
      });
    } else {
      await postLedgerTransaction(tx, {
        type: 'PAYMENT_CAPTURE',
        paymentId: payment.id,
        description: `Test capture ${payment.ref}`,
        entries: [
          { account: 'GATEWAY_CLEARING', debit: payment.amount },
          { account: 'PLATFORM_AI_REVENUE', credit: payment.amount },
        ],
      });
    }
  },
  async onFailed(_tx, payment) {
    const entity = entities.get(payment.referenceId);
    if (entity) entity.failed += 1;
  },
  async onRefunded(_tx, payment) {
    const entity = entities.get(payment.referenceId);
    if (entity) entity.refunded += 1;
  },
};

/** Installs the fake handler on TEST_PURPOSE (call in beforeAll/beforeEach). */
export function installFakeHandler(): void {
  unregisterPaymentPurposeForTests(TEST_PURPOSE);
  registerPaymentPurpose(TEST_PURPOSE, fakeHandler);
}

/** Creates a payable fake entity for `userId`. */
export function fakeEntity(userId: string, amount = 1500, extra: Partial<FakeEntity> = {}): FakeEntity {
  const entity: FakeEntity = { id: randomUUID(), userId, amount, payable: true, succeeded: 0, failed: 0, refunded: 0, ...extra };
  entities.set(entity.id, entity);
  return entity;
}

/** POST /api/v1/payments. */
export async function postPayment(
  app: FastifyInstance,
  user: { id: string; roles: ('CUSTOMER' | 'PROFESSIONAL' | 'SUPPLIER' | 'ADMIN')[] },
  body: { purpose?: PaymentPurpose; referenceId: string; method: PaymentMethod | string; wallet?: { mobileNumber: string; cnicLast6?: string }; discountCode?: string },
  idempotencyKey?: string,
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: 'POST',
    url: '/api/v1/payments',
    headers: { ...(await authHeaders(user)), ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}) },
    payload: { purpose: body.purpose ?? TEST_PURPOSE, ...body },
  });
}

/** Presses a TEST MODE simulator button. */
export async function simulate(app: FastifyInstance, paymentId: string, action: 'approve' | 'decline' | 'cancel' | 'delay' | 'expire', scenario?: 'WRONG_AMOUNT' | 'WRONG_CURRENCY' | 'CASH'): Promise<LightMyRequestResponse> {
  const form = new URLSearchParams({ t: signPageToken('simulator', paymentId), action, ...(scenario ? { scenario } : {}) });
  return app.inject({ method: 'POST', url: `/pay/simulator/${paymentId}/action`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: form.toString() });
}

/** Waits until `check` passes (polling the database), or fails after `timeoutMs`. */
export async function waitFor<T>(load: () => Promise<T>, check: (value: T) => boolean, timeoutMs = 8_000): Promise<T> {
  const started = Date.now();
  let value = await load();
  while (!check(value)) {
    if (Date.now() - started > timeoutMs) {
      expect.fail(`Condition not met within ${timeoutMs} ms: ${JSON.stringify(value, null, 0)?.slice(0, 500)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    value = await load();
  }
  return value;
}

/** Reloads a payment. */
export function loadPayment(id: string): Promise<Payment> {
  return prisma.payment.findUniqueOrThrow({ where: { id } });
}

/** Waits until the queued wallet request was sent AND its first provider results were applied. */
export async function waitForWalletSent(id: string): Promise<Payment> {
  const { waitForWalletInitiation } = await import('../../src/modules/payments/inquiry');
  await waitForWalletInitiation(id);
  return waitFor(
    () => loadPayment(id),
    (p) => p.status !== 'PENDING' || (p.metadata as { walletInit?: string } | null)?.walletInit === 'SENT',
  );
}

/** Lets the next GET /payments/:id run a provider inquiry immediately. */
export async function clearInquiryThrottle(id: string): Promise<void> {
  await prisma.payment.update({ where: { id }, data: { lastInquiryAt: null } });
}

/** GET /api/v1/payments/:id as `user`. */
export async function getPayment(app: FastifyInstance, user: { id: string; roles: ('CUSTOMER' | 'PROFESSIONAL' | 'SUPPLIER' | 'ADMIN')[] }, id: string) {
  const res = await app.inject({ method: 'GET', url: `/api/v1/payments/${id}`, headers: await authHeaders(user) });
  expect(res.statusCode).toBe(200);
  return res.json() as { id: string; status: string; failureCode: string | null; review: { required: boolean }; invoiceId: string | null; [key: string]: unknown };
}

/** Σdebit === Σcredit over the whole ledger. */
export async function expectLedgerBalanced(): Promise<void> {
  const sum = await prisma.ledgerEntry.aggregate({ _sum: { debit: true, credit: true } });
  expect(sum._sum.debit ?? 0).toBe(sum._sum.credit ?? 0);
}
