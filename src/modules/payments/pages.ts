/**
 * HTML pages under /pay (ARCHITECTURE.md §7):
 *   GET  /pay/launch/:paymentId?t=…        verify the short-lived token, then 302 to the hosted checkout (Safepay,
 *                                         fresh TBT every hit) or render an auto-submitting POST form (JazzCash).
 *   GET  /pay/return/:paymentId[?t=&tracker=]   "Returning to Poday Wala…" + deep link podaywala://pay/<id> and a web
 *                                         link; shows no payment details without a valid token.
 *   GET  /pay/return/:paymentId/cancelled  same, after a cancelled hosted checkout.
 * Dev simulator only (404 otherwise; never in production), all pages labelled "TEST MODE":
 *   GET  /pay/simulator/:paymentId?t=…     simulated checkout / wallet approval / Raast QR page
 *   POST /pay/simulator/:paymentId/action  Approve / Decline / Cancel / Delay (+ test scenarios)
 *   GET  /pay/simulator/safepay/checkout   simulated Safepay hosted checkout (validates the emulator's TBT)
 *   POST /pay/simulator/jazzcash/merchantform  simulated JazzCash hosted page (verifies our pp_SecureHash)
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { env } from '../../config/env';
import { prisma, type Payment } from '../../lib/db';
import { html, rawHtml } from '../../lib/html';
import { parseWith } from '../../lib/http';
import { logger } from '../../lib/logger';
import { apiUrl, appDeepLink, appWebLink, isPaymentSimulatorEnabled, signPageToken, verifyPageToken } from './config';
import { toPaymentDTO } from './dto';
import { layout, nonces, sendHtml } from './html-page';
import { inquireAndApply } from './inquiry';
import { patchPaymentNow, readMeta } from './meta';
import { adapterForPayment } from './providers';
import { verifyJazzcashHash } from './providers/jazzcash/hash';
import { performSimulatorAction, simulatorFlavour, type SimAction, type SimScenario } from './simulator/actions';
import { isSimTbtValid } from './simulator/emulator';
import { SIM_JAZZCASH } from './simulator/keys';
import { OPEN_STATUSES } from './state';
import { METHOD_LABELS } from './types';
import { asRecord, rupees, settleWithin } from './util';

const PAGE_RATE_LIMIT = { rateLimit: { max: 120, timeWindow: '1 minute' } };
const paymentParams = z.object({ paymentId: z.uuid() });

function messagePage(reply: FastifyReply, input: { title: string; message: string; paymentId?: string | null; status?: number; testMode?: boolean }): FastifyReply {
  const n = nonces(reply);
  const links = input.paymentId
    ? html`<a class="btn" href="${appDeepLink(input.paymentId)}">Open the Poday Wala app</a><a class="btn secondary" href="${appWebLink(input.paymentId)}">Continue on the web</a>`
    : html`<a class="btn" href="${`${env.APP_DEEP_LINK_SCHEME}://payments`}">Open the Poday Wala app</a>`;
  const body = html`<div class="card">${input.testMode ? html`<div class="test">TEST MODE - simulated payment, no real money moves</div>` : ''}<h1>${input.title}</h1><p>${input.message}</p>${links}</div>`;
  return sendHtml(reply, layout({ title: input.title, nonce: n, body }), { status: input.status ?? 200 });
}

function returnPage(reply: FastifyReply, payment: Payment | null, input: { tokenValid: boolean; cancelled: boolean }): FastifyReply {
  const n = nonces(reply);
  const id = payment?.id ?? null;
  const deep = id ? appDeepLink(id) : `${env.APP_DEEP_LINK_SCHEME}://payments`;
  const web = id ? appWebLink(id) : `${env.APP_WEB_URL}/payments`;
  let line = 'We are confirming your payment with the provider. Return to the app to see the verified result.';
  if (input.cancelled) line = 'You left the checkout. Return to the app to try again or choose another payment method.';
  if (payment && input.tokenValid) line = toPaymentDTO(payment).statusMessage;
  const body = html`<div class="card">
${payment?.isSimulated ? html`<div class="test">TEST MODE - simulated payment</div>` : ''}
<h1>Returning to Poday Wala…</h1>
<p>${line}</p>
<a class="btn" id="open-app" href="${deep}">Open the Poday Wala app</a>
<a class="btn secondary" id="open-web" href="${web}">Continue on the web</a>
<p class="small">Only the app shows whether a payment succeeded - this page never confirms payments.</p>
</div>
<script nonce="${n.script}">(function(){var mobile=/Android|iPhone|iPad|iPod/i.test(navigator.userAgent);setTimeout(function(){window.location.replace(mobile?${rawHtml(JSON.stringify(deep))}:${rawHtml(JSON.stringify(web))});},700);})();</script>`;
  return sendHtml(reply, layout({ title: 'Returning to Poday Wala', nonce: n, body }));
}

function autoSubmitPage(reply: FastifyReply, input: { action: string; fields: Record<string, string>; title: string; testMode: boolean; providerLabel: string }): FastifyReply {
  const n = nonces(reply);
  const origin = new URL(input.action).origin;
  const body = html`<div class="card">
${input.testMode ? html`<div class="test">TEST MODE - simulated provider page</div>` : ''}
<h1>${input.title}</h1>
<p>Taking you to ${input.providerLabel}…</p>
<form id="pay-form" method="post" action="${input.action}">
${Object.entries(input.fields).map(([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`)}
<button class="btn" type="submit">Continue to ${input.providerLabel}</button>
</form>
</div>
<script nonce="${n.script}">document.getElementById('pay-form').submit();</script>`;
  return sendHtml(reply, layout({ title: input.title, nonce: n, body }), { formAction: [origin] });
}

function simulatorPage(reply: FastifyReply, payment: Payment, notice: string | null): FastifyReply {
  const n = nonces(reply);
  const flavour = simulatorFlavour(payment);
  const token = signPageToken('simulator', payment.id);
  const meta = readMeta(payment);
  const provider = flavour === 'card' ? 'Safepay card checkout' : flavour === 'raast' ? 'Raast' : METHOD_LABELS[payment.method];
  const what =
    flavour === 'card'
      ? 'This page stands in for the hosted card checkout. Card details are never entered here.'
      : flavour === 'raast'
        ? 'This page stands in for the customer paying the Raast request / QR in their bank app.'
        : `This page stands in for the customer's phone: the ${provider} approval prompt.`;
  const button = (action: SimAction, label: string, style = '', scenario: SimScenario | null = null) =>
    html`<form method="post" action="${apiUrl(`/pay/simulator/${payment.id}/action`)}"><input type="hidden" name="t" value="${token}"><input type="hidden" name="action" value="${action}">${
      scenario ? html`<input type="hidden" name="scenario" value="${scenario}">` : ''
    }<button class="btn ${style}" type="submit">${label}</button></form>`;
  const open = OPEN_STATUSES.has(payment.status);
  const qr = meta.sim?.raast?.kind === 'DYNAMIC_QR' && asRecord(payment.nextAction)?.type === 'QR' ? String(asRecord(payment.nextAction)?.qrPayload ?? '') : null;
  const body = html`<div class="card">
<div class="test">TEST MODE - simulated ${provider}. No real money moves.</div>
<h1>${rupees(payment.amount)}</h1>
<p>${meta.description ?? 'Payment'} · ${payment.ref}</p>
<p class="small">${what}</p>
${qr ? html`<p class="overline">Test payload (not a real Raast QR)</p><p class="small"><code>${qr}</code></p>` : ''}
${notice ? html`<p><strong>${notice}</strong></p>` : ''}
${
  open
    ? html`${button('approve', flavour === 'card' ? 'Pay (simulate success)' : 'Approve')}
${button('decline', 'Decline', 'secondary')}
${button('cancel', 'Cancel', 'secondary')}
${button('delay', 'Delay (succeed without notification)', 'secondary')}
${flavour === 'raast' ? button('expire', 'Let it expire', 'secondary') : ''}
<details class="small"><summary>More test scenarios</summary>
${button('approve', 'Provider reports a WRONG AMOUNT', 'danger', 'WRONG_AMOUNT')}
${flavour === 'easypaisa' ? '' : button('approve', 'Provider reports a WRONG CURRENCY', 'danger', 'WRONG_CURRENCY')}
${button('approve', 'Provider reports a CASH / OTC method (must be rejected)', 'danger', 'CASH')}
</details>`
    : html`<p>This payment is ${payment.status.toLowerCase().replace('_', ' ')}.</p><a class="btn" href="${appDeepLink(payment.id)}">Open the Poday Wala app</a><a class="btn secondary" href="${appWebLink(payment.id)}">Continue on the web</a>`
}
</div>`;
  return sendHtml(reply, layout({ title: 'TEST MODE payment simulator', nonce: n, body }));
}

const actionBody = z.object({
  t: z.string().max(200),
  action: z.enum(['approve', 'decline', 'cancel', 'delay', 'expire']),
  scenario: z.enum(['WRONG_AMOUNT', 'WRONG_CURRENCY', 'CASH']).optional(),
});

/** Routes registered under /pay. */
export const payPageRoutes: FastifyPluginAsync = async (app) => {
  app.get('/launch/:paymentId', { config: PAGE_RATE_LIMIT }, async (req: FastifyRequest, reply: FastifyReply) => {
    const params = paymentParams.safeParse(req.params);
    const token = asRecord(req.query)?.t;
    if (!params.success || !verifyPageToken(token, 'launch', params.data.paymentId)) {
      return messagePage(reply, { title: 'This payment link has expired', message: 'Go back to the Poday Wala app and start the payment again.', status: 403 });
    }
    const payment = await prisma.payment.findUnique({ where: { id: params.data.paymentId } });
    if (!payment || !OPEN_STATUSES.has(payment.status) || (payment.expiresAt && payment.expiresAt < new Date()) || asRecord(payment.nextAction)?.type !== 'REDIRECT') {
      return messagePage(reply, { title: 'This payment is no longer open', message: 'Go back to the Poday Wala app to see its status or start a new payment.', paymentId: payment?.id ?? null, status: 410 });
    }
    const adapter = adapterForPayment(payment);
    if (!adapter?.launch || !adapter.isConfigured()) {
      return messagePage(reply, { title: 'Payment method unavailable', message: 'This payment method is not available right now. Please choose another one in the app.', paymentId: payment.id, status: 503 });
    }
    try {
      const outcome = await adapter.launch(payment);
      const now = new Date();
      const updated = await patchPaymentNow(payment.id, { lastLaunchAt: now.toISOString() });
      await prisma.payment.update({ where: { id: payment.id }, data: { nextInquiryAt: adapter.nextInquiryAt(updated, now) } });
      if (outcome.kind === 'redirect') {
        return reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').redirect(outcome.url, 302);
      }
      return autoSubmitPage(reply, { action: outcome.action, fields: outcome.fields, title: 'Opening secure checkout', testMode: payment.isSimulated, providerLabel: outcome.providerLabel });
    } catch (error) {
      logger.error({ err: error, paymentId: payment.id }, 'Could not launch the hosted checkout');
      return messagePage(reply, { title: 'Checkout unavailable', message: 'We could not open the secure checkout. Please try again in a moment or choose another payment method.', paymentId: payment.id, status: 502 });
    }
  });

  app.get('/return', { config: PAGE_RATE_LIMIT }, async (_req, reply) => returnPage(reply, null, { tokenValid: false, cancelled: false }));

  const handleReturn = async (req: FastifyRequest, reply: FastifyReply, cancelled: boolean) => {
    const params = paymentParams.safeParse(req.params);
    if (!params.success) return returnPage(reply, null, { tokenValid: false, cancelled });
    const query = asRecord(req.query) ?? {};
    let payment = await prisma.payment.findUnique({ where: { id: params.data.paymentId } });
    if (payment && OPEN_STATUSES.has(payment.status)) {
      const tracker = typeof query.tracker === 'string' ? query.tracker : null;
      const trusted = verifyPageToken(query.t, 'return', payment.id);
      // Untrusted browser signal: it only triggers a (throttled) server-to-server status inquiry.
      if (trusted || cancelled || (tracker && tracker === payment.providerTxnId)) {
        await settleWithin(inquireAndApply(payment.id, { reason: 'RETURN' }), 6_000, null);
        payment = await prisma.payment.findUnique({ where: { id: payment.id } });
      } else if (tracker) {
        logger.warn({ paymentId: payment.id }, 'Return URL tracker does not match the payment - ignored');
      }
    }
    return returnPage(reply, payment, { tokenValid: Boolean(payment) && verifyPageToken(query.t, 'return', params.data.paymentId), cancelled });
  };
  app.get('/return/:paymentId', { config: PAGE_RATE_LIMIT }, async (req, reply) => handleReturn(req, reply, false));
  app.get('/return/:paymentId/cancelled', { config: PAGE_RATE_LIMIT }, async (req, reply) => handleReturn(req, reply, true));

  // ------------------------------------------------------------------ dev simulator (TEST MODE) ----
  app.get('/simulator/safepay/checkout', { config: PAGE_RATE_LIMIT }, async (req: FastifyRequest, reply: FastifyReply) => {
    if (!isPaymentSimulatorEnabled()) return reply.callNotFound();
    const query = asRecord(req.query) ?? {};
    const tracker = typeof query.tracker === 'string' ? query.tracker : '';
    if (!isSimTbtValid(typeof query.tbt === 'string' ? query.tbt : null)) {
      return messagePage(reply, { title: 'Checkout session expired', message: 'Go back to the app and open the payment again.', status: 403, testMode: true });
    }
    const payment = await prisma.payment.findFirst({ where: { provider: 'safepay', providerTxnId: tracker, isSimulated: true } });
    if (!payment) return messagePage(reply, { title: 'Unknown checkout', message: 'Go back to the app and start again.', status: 404, testMode: true });
    return simulatorPage(reply, payment, null);
  });

  app.post('/simulator/jazzcash/merchantform', { config: PAGE_RATE_LIMIT }, async (req: FastifyRequest, reply: FastifyReply) => {
    if (!isPaymentSimulatorEnabled()) return reply.callNotFound();
    const fields = asRecord(req.body) ?? {};
    if (!verifyJazzcashHash(SIM_JAZZCASH.integritySalt, fields) || fields.pp_MerchantID !== SIM_JAZZCASH.merchantId) {
      return messagePage(reply, { title: 'Request Rejected', message: 'The simulated JazzCash page rejected the request (invalid pp_SecureHash).', status: 400, testMode: true });
    }
    const payment = await prisma.payment.findFirst({ where: { provider: 'jazzcash', providerRef: String(fields.pp_TxnRefNo ?? ''), isSimulated: true } });
    if (!payment || String(payment.amount * 100) !== fields.pp_Amount || fields.pp_TxnType === 'OTC' || !fields.pp_TxnType) {
      return messagePage(reply, { title: 'Request Rejected', message: 'The simulated JazzCash page rejected the request.', status: 400, testMode: true });
    }
    if (!readMeta(payment).sim) await patchPaymentNow(payment.id, { sim: { state: 'AWAITING', updatedAt: new Date().toISOString() } });
    return simulatorPage(reply, payment, null);
  });

  app.get('/simulator/:paymentId', { config: PAGE_RATE_LIMIT }, async (req: FastifyRequest, reply: FastifyReply) => {
    if (!isPaymentSimulatorEnabled()) return reply.callNotFound();
    const params = paymentParams.safeParse(req.params);
    const token = asRecord(req.query)?.t;
    if (!params.success || !verifyPageToken(token, 'simulator', params.data.paymentId)) {
      return messagePage(reply, { title: 'Link expired', message: 'Open the test approval page again from the app.', status: 403, testMode: true });
    }
    const payment = await prisma.payment.findUnique({ where: { id: params.data.paymentId } });
    if (!payment?.isSimulated) return messagePage(reply, { title: 'Not a test payment', message: 'Only simulated payments can be approved here.', status: 404, testMode: true });
    const notice = typeof asRecord(req.query)?.notice === 'string' ? 'The simulated bank declined the card.' : null;
    return simulatorPage(reply, payment, notice);
  });

  app.post('/simulator/:paymentId/action', { config: PAGE_RATE_LIMIT }, async (req: FastifyRequest, reply: FastifyReply) => {
    if (!isPaymentSimulatorEnabled()) return reply.callNotFound();
    const params = paymentParams.safeParse(req.params);
    const body = parseWith(actionBody, req.body ?? {}, 'body');
    if (!params.success || !verifyPageToken(body.t, 'simulator', params.data.paymentId)) {
      return messagePage(reply, { title: 'Link expired', message: 'Open the test approval page again from the app.', status: 403, testMode: true });
    }
    const payment = await prisma.payment.findUnique({ where: { id: params.data.paymentId } });
    if (!payment?.isSimulated) return messagePage(reply, { title: 'Not a test payment', message: 'Only simulated payments can be approved here.', status: 404, testMode: true });
    if (!OPEN_STATUSES.has(payment.status) && body.action !== 'approve') {
      return messagePage(reply, { title: 'Payment already closed', message: `This payment is ${payment.status.toLowerCase()}.`, paymentId: payment.id, testMode: true });
    }
    const result = await performSimulatorAction(app, payment, body.action, body.scenario ?? null);
    if (result.kind === 'redirect') return reply.redirect(result.location, 303);
    if (result.kind === 'form') return autoSubmitPage(reply, { action: result.action, fields: result.fields, title: 'Returning to the merchant', testMode: true, providerLabel: 'Poday Wala' });
    return messagePage(reply, { title: result.title, message: result.message, paymentId: payment.id, testMode: true });
  });
};
