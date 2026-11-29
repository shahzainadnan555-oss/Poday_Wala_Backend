/**
 * Payments core: payable lookup, validation (cashless), method availability, Idempotency-Key, reuse of open
 * payments, row-locked concurrent callbacks, purpose-handler failure rollback, duplicate payments, history,
 * invoices (JSON + printable HTML) and access control.
 */
import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.PAYMENT_SIMULATOR_ENABLED = 'true';
});

import { prisma, type User } from '../../src/lib/db';
import { setSetting } from '../../src/lib/settings';
import { signPageToken } from '../../src/modules/payments/config';
import { applyProviderResult } from '../../src/modules/payments/state';
import { authHeaders, buildTestApp, createUser, resetDb } from '../helpers';
import { clearInquiryThrottle, entities, expectLedgerBalanced, fakeEntity, getPayment, installFakeHandler, loadPayment, postPayment, simulate, TEST_PURPOSE } from './helpers';

describe('payments core flow', () => {
  let app: FastifyInstance;
  let customer: User;

  beforeAll(async () => {
    app = await buildTestApp();
    installFakeHandler();
  });
  beforeEach(async () => {
    await resetDb();
    entities.clear();
    customer = await createUser({ phoneVerified: true });
  });
  afterAll(async () => {
    await app.close();
  });

  it('GET /payable returns the server amount, description and amount-aware methods (TEST MODE)', async () => {
    const entity = fakeEntity(customer.id, 250_000);
    const res = await app.inject({ method: 'GET', url: `/api/v1/payments/payable?purpose=${TEST_PURPOSE}&referenceId=${entity.id}`, headers: await authHeaders(customer) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ amount: 250_000, currency: 'PKR', discountEligible: false });
    expect(body.description).toMatch(/Test milestone/);
    const methods = Object.fromEntries((body.methods as Array<{ method: string; enabled: boolean; reason?: string; testMode?: boolean }>).map((m) => [m.method, m]));
    expect(Object.keys(methods)).toEqual(['JAZZCASH', 'EASYPAISA', 'RAAST', 'CARD']);
    expect(methods.JAZZCASH).toMatchObject({ enabled: true, testMode: true });
    expect(methods.CARD).toMatchObject({ enabled: false });
    expect(methods.CARD?.reason).toMatch(/Rs 200,000/);
    // Someone else's item is not payable by this user.
    const other = await createUser();
    expect((await app.inject({ method: 'GET', url: `/api/v1/payments/payable?purpose=${TEST_PURPOSE}&referenceId=${entity.id}`, headers: await authHeaders(other) })).statusCode).toBe(404);
  });

  it('accepts only the four digital methods (cash / COD / anything else → 400)', async () => {
    const entity = fakeEntity(customer.id);
    for (const method of ['CASH', 'COD', 'cash', 'OTC', 'BANK_TRANSFER', '']) {
      const res = await postPayment(app, customer, { referenceId: entity.id, method });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
    expect(await prisma.payment.count()).toBe(0);
    expect((await postPayment(app, customer, { referenceId: 'not-a-uuid', method: 'CARD' })).statusCode).toBe(400);
  });

  it('refuses methods the owner disabled and amounts above a method limit', async () => {
    await setSetting('payments.enabledMethods', ['JAZZCASH', 'EASYPAISA', 'RAAST'], null);
    const entity = fakeEntity(customer.id, 1000);
    const res = await postPayment(app, customer, { referenceId: entity.id, method: 'CARD' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('PAYMENT_METHOD_UNAVAILABLE');
    await setSetting('payments.enabledMethods', ['JAZZCASH', 'EASYPAISA', 'RAAST', 'CARD'], null);
    const big = fakeEntity(customer.id, 350_000);
    const tooBig = await postPayment(app, customer, { referenceId: big.id, method: 'CARD' });
    expect(tooBig.statusCode).toBe(409);
    expect(tooBig.json().error.message).toMatch(/Raast/);
  });

  it('Idempotency-Key: same key + same body replays; same key + different body → 409; bad key → 400', async () => {
    const entity = fakeEntity(customer.id, 1200);
    const key = randomUUID();
    const first = await postPayment(app, customer, { referenceId: entity.id, method: 'CARD' }, key);
    expect(first.statusCode).toBe(201);
    const replay = await postPayment(app, customer, { referenceId: entity.id, method: 'CARD' }, key);
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json().payment.id).toBe(first.json().payment.id);
    const changed = await postPayment(app, customer, { referenceId: entity.id, method: 'RAAST' }, key);
    expect(changed.statusCode).toBe(409);
    expect(changed.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await postPayment(app, customer, { referenceId: entity.id, method: 'CARD' }, 'not-a-uuid')).statusCode).toBe(400);
    expect(await prisma.payment.count()).toBe(1);
  });

  it('reuses an open payment for the same method; another method creates a new one', async () => {
    const entity = fakeEntity(customer.id, 1300);
    const a = await postPayment(app, customer, { referenceId: entity.id, method: 'CARD' });
    const b = await postPayment(app, customer, { referenceId: entity.id, method: 'CARD' });
    expect(b.statusCode).toBe(200);
    expect(b.json()).toMatchObject({ reused: true });
    expect(b.json().payment.id).toBe(a.json().payment.id);
    const c = await postPayment(app, customer, { referenceId: entity.id, method: 'RAAST' });
    expect(c.statusCode).toBe(201);
    expect(c.json().payment.id).not.toBe(a.json().payment.id);
  });

  it('concurrent verified callbacks for one payment: row lock → exactly one transition and one handler call', async () => {
    const entity = fakeEntity(customer.id, 1400);
    const { payment } = (await postPayment(app, customer, { referenceId: entity.id, method: 'CARD' })).json();
    const row = await loadPayment(payment.id);
    const result = (n: number) =>
      applyProviderResult(payment.id, {
        status: 'SUCCEEDED',
        verified: true,
        amountMinor: 140_000,
        currency: 'PKR',
        reportedRef: row.ref,
        providerTxnId: `track_${n}`,
        event: { kind: 'WEBHOOK', dedupeKey: `test:concurrent:${payment.id}:${n}`, payload: { n } },
      });
    const outcomes = await Promise.all([result(1), result(2), result(3), result(4)]);
    expect(outcomes.filter((o) => o.changed)).toHaveLength(1);
    expect(entity.succeeded).toBe(1);
    expect(await prisma.invoice.count({ where: { paymentId: payment.id } })).toBe(1);
    expect(await prisma.ledgerTransaction.count({ where: { paymentId: payment.id } })).toBe(1);
    await expectLedgerBalanced();
  });

  it('an unverified result never changes state', async () => {
    const entity = fakeEntity(customer.id, 1000);
    const { payment } = (await postPayment(app, customer, { referenceId: entity.id, method: 'CARD' })).json();
    const outcome = await applyProviderResult(payment.id, { status: 'SUCCEEDED', verified: false, amountMinor: 100_000, currency: 'PKR', event: { kind: 'CALLBACK', payload: {} } });
    expect(outcome.changed).toBe(false);
    expect((await loadPayment(payment.id)).status).toBe('PENDING');
  });

  it('purpose handler failure rolls everything back, flags finance, and the next inquiry applies it', async () => {
    const admin = await createUser({ roles: ['ADMIN'], adminPermissions: ['SUPER_ADMIN'] });
    const entity = fakeEntity(customer.id, 1600, { failOnSuccess: true });
    const { payment } = (await postPayment(app, customer, { referenceId: entity.id, method: 'RAAST' })).json();
    await simulate(app, payment.id, 'approve');
    const stuck = await loadPayment(payment.id);
    expect(stuck.status).toBe('PENDING');
    expect(stuck.reviewRequired).toBe(true);
    expect(stuck.reviewReason).toBe('HANDLER_FAILED');
    expect(await prisma.invoice.count({ where: { paymentId: payment.id } })).toBe(0);
    expect(await prisma.ledgerTransaction.count({ where: { paymentId: payment.id } })).toBe(0);
    expect(await prisma.paymentEvent.count({ where: { paymentId: payment.id, processingError: { startsWith: 'HANDLER_FAILED' } } })).toBe(1);
    expect(await prisma.notification.count({ where: { userId: admin.id, type: 'PAYMENT_REVIEW_REQUIRED' } })).toBe(1);

    entity.failOnSuccess = false;
    await clearInquiryThrottle(payment.id);
    const dto = await getPayment(app, customer, payment.id);
    expect(dto.status).toBe('SUCCESSFUL');
    expect(dto.review.required).toBe(false);
    expect(entity.succeeded).toBe(1);
  });

  it('a second success for an already-paid item is booked as unapplied with an automatic refund request', async () => {
    const entity = fakeEntity(customer.id, 1700);
    const first = (await postPayment(app, customer, { referenceId: entity.id, method: 'RAAST' })).json().payment;
    const second = (await postPayment(app, customer, { referenceId: entity.id, method: 'CARD' })).json().payment;
    await simulate(app, first.id, 'approve');
    await applyProviderResult(second.id, { status: 'SUCCEEDED', verified: true, amountMinor: 170_000, currency: 'PKR', reportedRef: second.ref, event: { kind: 'WEBHOOK', dedupeKey: `dup:${second.id}`, payload: {} } });
    const dup = await loadPayment(second.id);
    expect(dup).toMatchObject({ status: 'SUCCESSFUL', reviewRequired: true, reviewReason: 'DUPLICATE_PAYMENT' });
    expect(entity.succeeded).toBe(1);
    expect(await prisma.refund.count({ where: { paymentId: second.id, status: 'REQUESTED', amount: 1700 } })).toBe(1);
    const dto = await getPayment(app, customer, second.id);
    expect(dto.review.required).toBe(true);
    await expectLedgerBalanced();
  });

  it('history, access control (payer / finance admin only) and invoices', async () => {
    const entity = fakeEntity(customer.id, 2000);
    const { payment } = (await postPayment(app, customer, { referenceId: entity.id, method: 'RAAST' })).json();
    await simulate(app, payment.id, 'approve');

    const list = await app.inject({ method: 'GET', url: '/api/v1/payments?page=1&pageSize=10', headers: await authHeaders(customer) });
    expect(list.json()).toMatchObject({ total: 1, page: 1, hasMore: false });
    expect(list.json().items[0]).toMatchObject({ id: payment.id, status: 'SUCCESSFUL', methodLabel: 'Raast' });

    const stranger = await createUser();
    expect((await app.inject({ method: 'GET', url: `/api/v1/payments/${payment.id}`, headers: await authHeaders(stranger) })).statusCode).toBe(404);
    const finance = await createUser({ roles: ['ADMIN'], adminPermissions: ['FINANCE'] });
    expect((await app.inject({ method: 'GET', url: `/api/v1/payments/${payment.id}`, headers: await authHeaders(finance) })).statusCode).toBe(200);

    const invoices = await app.inject({ method: 'GET', url: '/api/v1/invoices', headers: await authHeaders(customer) });
    expect(invoices.statusCode).toBe(200);
    const invoice = invoices.json().items[0];
    expect(invoice.number).toMatch(/^PW-INV-\d{4}-\d{6}$/);
    expect(invoice).toMatchObject({ total: 2000, subtotal: 2000, discount: 0, currency: 'PKR' });
    expect(invoice.payment).toMatchObject({ method: 'RAAST', status: 'SUCCESSFUL' });
    expect((await app.inject({ method: 'GET', url: `/api/v1/invoices/${invoice.id}`, headers: await authHeaders(stranger) })).statusCode).toBe(404);

    const html = await app.inject({ method: 'GET', url: `/api/v1/invoices/${invoice.id}/html`, headers: await authHeaders(customer) });
    expect(html.statusCode).toBe(200);
    expect(html.headers['content-type']).toContain('text/html');
    expect(html.body).toContain('Paid digitally via Raast');
    expect(html.body).toContain(invoice.number);
    expect(html.body).toContain('TEST MODE');
    expect(html.body).not.toMatch(/\bcash\b/i);
    const viaToken = await app.inject({ method: 'GET', url: `/api/v1/invoices/${invoice.id}/html?t=${signPageToken('invoice', invoice.id)}` });
    expect(viaToken.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: `/api/v1/invoices/${invoice.id}/html` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/api/v1/invoices/${invoice.id}/html?t=${signPageToken('invoice', payment.id)}` })).statusCode).toBe(404);
  });

  it('the return page shows status only with a valid token', async () => {
    const entity = fakeEntity(customer.id, 1000);
    const { payment } = (await postPayment(app, customer, { referenceId: entity.id, method: 'RAAST' })).json();
    await simulate(app, payment.id, 'approve');
    const withToken = await app.inject({ method: 'GET', url: `/pay/return/${payment.id}?t=${signPageToken('return', payment.id)}` });
    expect(withToken.body).toContain('Payment successful');
    const without = await app.inject({ method: 'GET', url: `/pay/return/${payment.id}` });
    expect(without.body).not.toContain('Payment successful');
    expect(without.body).toContain('Open the Poday Wala app');
    expect(without.body).toContain(`http://localhost:8081/pay/${payment.id}`);
  });
});
