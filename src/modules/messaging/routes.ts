/**
 * Messaging routes - OWNER: AUTH. Prefix /api/v1/auth/sms/status (SMS delivery-report webhooks).
 *
 *   POST /api/v1/auth/sms/status/twilio          Twilio StatusCallback (form-encoded, X-Twilio-Signature
 *                                                HMAC-SHA1 verified over PUBLIC_API_URL + path + params)
 *   POST|GET /api/v1/auth/sms/status/veevo/:token Veevo Tech DLR (JSON, form or query). Veevo signs
 *                                                nothing, so the URL carries a secret token
 *                                                (VEEVO_WEBHOOK_TOKEN, constant-time compare, 404 on
 *                                                mismatch) and reports are cross-checked against the
 *                                                stored message id + recipient.
 *
 * Both answer 200 with an empty body once processed (also for unknown messages) so providers stop
 * retrying; they update OtpRequest.deliveryStatus forward-only (./delivery.ts).
 *
 * The module's public API for other slices (sendSms, sendEmail, templates) lives in ./index.ts.
 */
import { parse as parseQueryString } from 'node:querystring';

import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { env } from '../../config/env';
import { timingSafeEqualStr } from '../../lib/crypto';
import { forbidden, notFound } from '../../lib/errors';
import { parseWith } from '../../lib/http';
import { assertMessagingConfigForBoot, getMessagingConfig } from './config';
import { applyDeliveryReport, isValidTwilioSignature, mapTwilioStatus, mapVeevoStatus, type FormParams } from './delivery';

const WEBHOOK_RATE_LIMIT = { max: 1200, timeWindow: '1 minute' };

const twilioCallbackSchema = z.object({
  AccountSid: z.string().max(64),
  MessageSid: z.string().regex(/^(SM|MM)[0-9a-fA-F]{32}$/).optional(),
  SmsSid: z.string().regex(/^(SM|MM)[0-9a-fA-F]{32}$/).optional(),
  MessageStatus: z.string().max(40).optional(),
  SmsStatus: z.string().max(40).optional(),
  ErrorCode: z.string().max(20).optional(),
  To: z.string().max(40).optional(),
});

const scalar = z.union([z.string(), z.number()]).transform((value) => String(value).trim());
const veevoReportSchema = z
  .object({
    MESSAGE_ID: scalar,
    DELIVERY_STATUS: scalar,
    RECEIPENT: scalar.optional(),
    RECIPIENT: scalar.optional(),
    ACCOUNT_ID: scalar.optional(),
    MEDIUM: scalar.optional(),
    DLR_SMS: scalar.optional(),
  })
  .transform((value) => ({ ...value, recipient: value.RECEIPENT ?? value.RECIPIENT }));

/** Normalises a parsed body/query into a flat record with upper-case keys (Veevo payloads are upper-case). */
function upperKeys(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    out[key.toUpperCase()] = Array.isArray(value) ? value[0] : value;
  }
  return out;
}

/** The URL Twilio requested, rebuilt from the PUBLIC base URL (never from Host headers behind proxies). */
function publicRequestUrl(req: FastifyRequest): string {
  return `${env.PUBLIC_API_URL}${req.url}`;
}

const messagingRoutes: FastifyPluginAsync = async (app) => {
  // Production refuses to boot with a broken SMS/email configuration (development only logs it).
  assertMessagingConfigForBoot();

  // Encapsulated to this plugin: Veevo's DLR content type is undocumented - accept text bodies too
  // (JSON or url-encoded text). Replaces Fastify's default text/plain parser in this scope only.
  app.removeContentTypeParser('text/plain');
  app.addContentTypeParser('text/plain', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body.trim() : '';
    if (!text) return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      done(null, parseQueryString(text));
    }
  });

  app.post('/twilio', { config: { rateLimit: WEBHOOK_RATE_LIMIT } }, async (req, reply) => {
    const twilio = getMessagingConfig().sms.twilio;
    if (!twilio?.authToken) throw notFound("This endpoint doesn't exist.");
    const params = (req.body && typeof req.body === 'object' ? req.body : {}) as FormParams;
    const signature = req.headers['x-twilio-signature'];
    const settings = req.headers['x-twilio-webhooks-signature-settings'];
    // Only the documented default (HMAC-SHA1 with the primary Auth Token) is supported.
    if (typeof settings === 'string' && settings && !/algorithm=HMAC_SHA1/i.test(settings)) {
      req.log.warn('Twilio callback uses unsupported signature settings - rejected');
      throw forbidden('Invalid signature.');
    }
    if (!isValidTwilioSignature({ authToken: twilio.authToken, signature: typeof signature === 'string' ? signature : undefined, url: publicRequestUrl(req), params })) {
      req.log.warn('Twilio callback with an invalid signature rejected');
      throw forbidden('Invalid signature.');
    }
    const body = parseWith(twilioCallbackSchema, params, 'body');
    if (body.AccountSid !== twilio.accountSid) {
      req.log.warn('Twilio callback for another account rejected');
      throw forbidden('Invalid account.');
    }
    const messageId = body.MessageSid ?? body.SmsSid;
    const status = body.MessageStatus ?? body.SmsStatus;
    if (messageId && status) {
      const mapped = mapTwilioStatus(status);
      await applyDeliveryReport({
        provider: 'twilio',
        providerMessageId: messageId,
        status: mapped,
        error: body.ErrorCode ? `TWILIO_${body.ErrorCode}` : status,
        recipient: body.To ?? null,
      });
    }
    return reply.code(200).send();
  });

  // The secret token is part of the URL: keep Fastify's request logs (which print URLs) off this route.
  app.route({
    method: ['GET', 'POST'],
    url: '/veevo/:token',
    logLevel: 'warn',
    config: { rateLimit: WEBHOOK_RATE_LIMIT },
    handler: async (req, reply) => {
      const veevo = getMessagingConfig().sms.veevo;
      const token = (req.params as { token?: unknown }).token;
      if (!veevo?.webhookToken || typeof token !== 'string' || !timingSafeEqualStr(token, veevo.webhookToken)) {
        throw notFound("This endpoint doesn't exist.");
      }
      const source = upperKeys(req.method === 'GET' ? req.query : req.body);
      const parsed = veevoReportSchema.safeParse(source);
      if (!parsed.success) {
        req.log.warn({ fields: Object.keys(source) }, 'Unrecognised Veevo delivery report ignored');
        return reply.code(200).send();
      }
      const report = parsed.data;
      if (report.MEDIUM && report.MEDIUM.toUpperCase() !== 'SMS') return reply.code(200).send();
      if (veevo.accountId && report.ACCOUNT_ID && report.ACCOUNT_ID !== veevo.accountId) {
        req.log.warn('Veevo delivery report for another account ignored');
        return reply.code(200).send();
      }
      const status = mapVeevoStatus(report.DELIVERY_STATUS);
      const errPart = report.DLR_SMS ? /\berr:(\S+)/i.exec(report.DLR_SMS)?.[1] : undefined;
      await applyDeliveryReport({
        provider: 'veevo',
        providerMessageId: report.MESSAGE_ID,
        status,
        error: `VEEVO_${report.DELIVERY_STATUS.toUpperCase()}${errPart ? `:${errPart}` : ''}`,
        recipient: report.recipient ?? null,
      });
      return reply.code(200).send();
    },
  });
};

export default messagingRoutes;
