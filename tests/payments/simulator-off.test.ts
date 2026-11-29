/**
 * With the simulator disabled and no provider configured: no method is offered, payments cannot be created,
 * simulator pages/transport do not exist, and simulator-signed callbacks are rejected (they can never touch
 * a real payment).
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.PAYMENT_SIMULATOR_ENABLED = 'false';
  for (const key of ['JAZZCASH_MERCHANT_ID', 'EASYPAISA_ENABLED', 'CARD_GATEWAY_PROVIDER', 'RAAST_PROVIDER']) process.env[key] = '';
});

import { randomUUID } from 'node:crypto';

import { prisma, type User } from '../../src/lib/db';
import { isPaymentSimulatorEnabled } from '../../src/modules/payments/config';
import { simulatorTransport } from '../../src/modules/payments/simulator/emulator';
import { simSafepayWebhook } from '../../src/modules/payments/simulator/actions';
import { authHeaders, buildTestApp, createUser, resetDb } from '../helpers';
import { entities, fakeEntity, installFakeHandler, postPayment } from './helpers';

describe('payment simulator disabled', () => {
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

  it('offers no method until a provider is configured', async () => {
    expect(isPaymentSimulatorEnabled()).toBe(false);
    const config = (await app.inject({ method: 'GET', url: '/api/v1/meta/config' })).json();
    for (const method of config.paymentMethods as Array<{ enabled: boolean; reason?: string; testMode?: boolean }>) {
      expect(method).toMatchObject({ enabled: false, reason: 'Not configured yet' });
      expect(method.testMode).toBeUndefined();
    }
    const entity = fakeEntity(customer.id, 1000);
    const res = await postPayment(app, customer, { referenceId: entity.id, method: 'JAZZCASH', wallet: { mobileNumber: '03001234567', cnicLast6: '123456' } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('PAYMENT_METHOD_UNAVAILABLE');
    expect(await prisma.payment.count()).toBe(0);
  });

  it('simulator pages and transport do not exist', async () => {
    const id = randomUUID();
    expect((await app.inject({ method: 'GET', url: `/pay/simulator/${id}?t=1.abc` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/pay/simulator/${id}/action`, payload: { t: 'x', action: 'approve' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/pay/simulator/safepay/checkout?tracker=track_x&tbt=y' })).statusCode).toBe(404);
    await expect(simulatorTransport({ method: 'GET', url: 'http://localhost:4000/pay/simulator/providers/safepay/x', timeoutMs: 1000 })).rejects.toThrow(/disabled/);
  });

  it('rejects simulator-signed callbacks (no simulated payment can be touched)', async () => {
    const payment = await prisma.payment.create({
      data: { ref: 'PW-PAY-SIM001', payerUserId: customer.id, purpose: 'MILESTONE', referenceId: randomUUID(), amount: 1000, method: 'CARD', provider: 'safepay', providerTxnId: 'track_sim', isSimulated: true, metadata: { sim: { state: 'PAID', tracker: 'track_sim' } } },
    });
    const { body, signature } = simSafepayWebhook(payment, 'payment.succeeded');
    const res = await app.inject({ method: 'POST', url: '/api/v1/payments/callbacks/safepay/webhook', headers: { 'content-type': 'application/json', 'x-sfpy-signature': signature }, payload: body });
    expect(res.statusCode).toBe(400);
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe('PENDING');
    const me = await app.inject({ method: 'GET', url: `/api/v1/payments/${payment.id}`, headers: await authHeaders(customer) });
    expect(me.json().status).toBe('PENDING');
  });
});
