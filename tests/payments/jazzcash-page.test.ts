/**
 * JazzCash Page Redirection fallback (CARD_GATEWAY_PROVIDER=jazzcash → pp_TxnType MPAY) through the simulator:
 * /pay/launch renders an auto-submitting signed form, the simulated JazzCash page verifies our pp_SecureHash, and its
 * signed browser POST to OUR return URL is hash-checked and confirmed by Status Inquiry.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.PAYMENT_SIMULATOR_ENABLED = 'true';
  process.env.CARD_GATEWAY_PROVIDER = 'jazzcash';
});

import { type User } from '../../src/lib/db';
import { buildTestApp, createUser, resetDb } from '../helpers';
import { entities, fakeEntity, installFakeHandler, loadPayment, postPayment, simulate } from './helpers';

function unescapeHtml(value: string): string {
  return value.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#96;/g, '`').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** Extracts the auto-submit form (action + hidden fields) from one of our HTML pages. */
function formOf(html: string): { action: string; fields: Record<string, string> } {
  const action = unescapeHtml(/<form id="pay-form" method="post" action="([^"]+)"/.exec(html)?.[1] ?? '');
  const fields: Record<string, string> = {};
  for (const match of html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)) fields[match[1] as string] = unescapeHtml(match[2] as string);
  return { action, fields };
}

describe('JazzCash hosted card page (MPAY) fallback (simulator)', () => {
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

  it('launch form → simulated page → signed browser return → inquiry → SUCCESSFUL', async () => {
    const entity = fakeEntity(customer.id, 3_500);
    const res = await postPayment(app, customer, { referenceId: entity.id, method: 'CARD' });
    expect(res.statusCode).toBe(201);
    const { payment, nextAction } = res.json();
    expect(nextAction.type).toBe('REDIRECT');
    const row = await loadPayment(payment.id);
    expect(row.provider).toBe('jazzcash');

    const launch = await app.inject({ method: 'GET', url: new URL(nextAction.url).pathname + new URL(nextAction.url).search });
    expect(launch.statusCode).toBe(200);
    expect(launch.headers['content-security-policy']).toContain('form-action');
    const form = formOf(launch.body);
    expect(form.action).toBe('http://localhost:4000/pay/simulator/jazzcash/merchantform');
    expect(form.fields).toMatchObject({ pp_TxnType: 'MPAY', pp_Version: '1.1', pp_Amount: '350000', pp_TxnCurrency: 'PKR', pp_TxnRefNo: row.providerRef });
    expect(form.fields.pp_SecureHash).toMatch(/^[0-9A-F]{64}$/);

    const page = await app.inject({ method: 'POST', url: '/pay/simulator/jazzcash/merchantform', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(form.fields).toString() });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('TEST MODE');
    const tampered = await app.inject({ method: 'POST', url: '/pay/simulator/jazzcash/merchantform', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ ...form.fields, pp_Amount: '1' }).toString() });
    expect(tampered.statusCode).toBe(400);

    const action = await simulate(app, payment.id, 'approve');
    expect(action.statusCode).toBe(200);
    const back = formOf(action.body);
    expect(back.action).toBe('http://localhost:4000/api/v1/payments/callbacks/jazzcash/return');
    expect(back.fields.pp_ResponseCode).toBe('000');
    const ret = await app.inject({ method: 'POST', url: '/api/v1/payments/callbacks/jazzcash/return', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(back.fields).toString() });
    expect(ret.statusCode).toBe(303);
    expect(String(ret.headers.location)).toContain(`/pay/return/${payment.id}?t=`);
    expect((await loadPayment(payment.id)).status).toBe('SUCCESSFUL');
    expect(entity.succeeded).toBe(1);
  });

  it('a tampered browser return is ignored (invalid hash) and the payment stays open', async () => {
    const entity = fakeEntity(customer.id, 1_200);
    const { payment, nextAction } = (await postPayment(app, customer, { referenceId: entity.id, method: 'CARD' })).json();
    await app.inject({ method: 'GET', url: new URL(nextAction.url).pathname + new URL(nextAction.url).search });
    const action = await simulate(app, payment.id, 'decline');
    const back = formOf(action.body);
    const forged = { ...back.fields, pp_ResponseCode: '000' };
    const ret = await app.inject({ method: 'POST', url: '/api/v1/payments/callbacks/jazzcash/return', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(forged).toString() });
    expect(ret.statusCode).toBe(303);
    const after = await loadPayment(payment.id);
    expect(after.status).not.toBe('SUCCESSFUL');
    expect(entity.succeeded).toBe(0);
  });
});
