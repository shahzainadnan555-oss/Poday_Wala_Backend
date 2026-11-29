/**
 * Transactional email - OWNER: AUTH. Other slices call {@link sendEmail} through `src/modules/messaging`.
 *
 *   const { html, text, subject } = renderSomeTemplate(...);           // ./templates.ts
 *   await sendEmail({ to: 'ali@example.com', subject, html, text });   // → { provider: 'resend', messageId }
 *
 * Adapters (docs/integrations/messaging.md §3): `resend` (Resend HTTP API, recommended: idempotency keys,
 * structured errors), `smtp` (any SMTP server via nodemailer, e.g. Resend SMTP or Amazon SES) and
 * `console` (development only: prints the text part to the API log and keeps it in the dev outbox).
 *
 * Throws 503 PROVIDER_NOT_CONFIGURED when no provider is usable and 502 PROVIDER_ERROR when the provider
 * rejected the message. Message bodies and API keys are never logged (except by the console provider).
 */
import nodemailer, { type Transporter } from 'nodemailer';
import { z } from 'zod';

import { randomHex } from '../../lib/crypto';
import { badRequest, providerError, providerNotConfigured } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { maskEmail } from '../../lib/mask';
import { getMessagingConfig, type EmailConfig, type EmailProviderKey, type ResendConfig, type SmtpConfig } from './config';
import { recordDevMessage } from './outbox';

/** Input of {@link sendEmail}. */
export interface SendEmailInput {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Overrides EMAIL_REPLY_TO. */
  replyTo?: string | null;
  /** Provider tags for analytics/webhooks, e.g. { purpose: 'verify_email' } (ASCII letters, digits, _ and -). */
  tags?: Record<string, string>;
  /** Same key → the provider sends at most once (Resend: 24 h). */
  idempotencyKey?: string;
}

/** Result of {@link sendEmail}: the provider accepted the message. */
export interface SendEmailResult {
  provider: EmailProviderKey;
  messageId: string;
}

const USER_AGENT = 'poday-wala-api/1.0';
const EMAIL_SEND_FAILED = "We couldn't send the email right now. Please try again in a few minutes.";

const recipientSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());
const TAG_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

class EmailProviderFailure extends Error {
  constructor(
    readonly retryable: boolean,
    readonly errorCode: string,
  ) {
    super(`Email provider failure: ${errorCode}`);
    this.name = 'EmailProviderFailure';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------------------------------

interface PreparedEmail {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo: string | null;
  tags: Array<{ name: string; value: string }>;
  idempotencyKey: string;
}

function sendViaConsole(email: PreparedEmail): SendEmailResult {
  recordDevMessage({ channel: 'email', to: email.to, subject: email.subject, body: email.text, html: email.html });
  // Development only: shows codes in the API log (the console provider is refused in production).
  logger.info({ channel: 'email', provider: 'console' }, `[DEV EMAIL - not really sent] to ${email.to}\nSubject: ${email.subject}\n\n${email.text}`);
  return { provider: 'console', messageId: `console-${randomHex(12)}` };
}

async function resendOnce(config: ResendConfig, email: PreparedEmail, timeoutMs: number): Promise<string> {
  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}/emails`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
        // Resend answers 403 (error 1010) without a User-Agent.
        'user-agent': USER_AGENT,
        'idempotency-key': email.idempotencyKey,
      },
      body: JSON.stringify({
        from: email.from,
        to: [email.to],
        subject: email.subject,
        html: email.html,
        text: email.text,
        ...(email.replyTo ? { reply_to: email.replyTo } : {}),
        ...(email.tags.length ? { tags: email.tags } : {}),
        // Stops Gmail from threading unrelated codes into one conversation.
        headers: { 'X-Entity-Ref-ID': randomHex(16) },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    throw new EmailProviderFailure(true, name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'TRANSPORT_ERROR');
  }
  let data: Record<string, unknown> | null = null;
  try {
    const json: unknown = await response.json();
    data = json && typeof json === 'object' ? (json as Record<string, unknown>) : null;
  } catch {
    data = null;
  }
  if (response.ok && data && typeof data.id === 'string' && data.id) return data.id;
  const name = data && typeof data.name === 'string' ? data.name : `HTTP_${response.status}`;
  // Retry only rate limits and server-side failures (same Idempotency-Key, so no duplicates).
  throw new EmailProviderFailure(response.status === 429 || response.status >= 500, `RESEND_${name.toUpperCase()}`);
}

async function sendViaResend(config: ResendConfig, email: PreparedEmail, timeoutMs: number): Promise<SendEmailResult> {
  try {
    return { provider: 'resend', messageId: await resendOnce(config, email, timeoutMs) };
  } catch (error) {
    if (!(error instanceof EmailProviderFailure) || !error.retryable) throw error;
    await sleep(500);
    return { provider: 'resend', messageId: await resendOnce(config, email, timeoutMs) };
  }
}

let smtpTransport: { key: string; transporter: Transporter } | null = null;

function getSmtpTransport(config: SmtpConfig, timeoutMs: number): Transporter {
  const key = JSON.stringify([config.host, config.port, config.secure, config.user, config.password, timeoutMs]);
  if (!smtpTransport || smtpTransport.key !== key) {
    smtpTransport?.transporter.close();
    smtpTransport = {
      key,
      transporter: nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: config.secure,
        requireTLS: !config.secure,
        auth: config.user && config.password ? { user: config.user, pass: config.password } : undefined,
        connectionTimeout: timeoutMs,
        greetingTimeout: timeoutMs,
        socketTimeout: timeoutMs * 2,
      }),
    };
  }
  return smtpTransport.transporter;
}

async function sendViaSmtp(config: SmtpConfig, email: PreparedEmail, timeoutMs: number): Promise<SendEmailResult> {
  try {
    const info = await getSmtpTransport(config, timeoutMs).sendMail({
      from: email.from,
      to: email.to,
      subject: email.subject,
      html: email.html,
      text: email.text,
      ...(email.replyTo ? { replyTo: email.replyTo } : {}),
      headers: { 'X-Entity-Ref-ID': randomHex(16), 'Resend-Idempotency-Key': email.idempotencyKey },
    });
    return { provider: 'smtp', messageId: typeof info.messageId === 'string' && info.messageId ? info.messageId : `smtp-${randomHex(8)}` };
  } catch (error) {
    const code = (error as { code?: unknown; responseCode?: unknown }).responseCode ?? (error as { code?: unknown }).code;
    throw new EmailProviderFailure(false, `SMTP_${typeof code === 'string' || typeof code === 'number' ? String(code) : 'ERROR'}`);
  }
}

// ---------------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------------

function prepare(input: SendEmailInput, config: EmailConfig): PreparedEmail {
  const to = recipientSchema.safeParse(input.to);
  if (!to.success) throw badRequest('Enter a valid email address.', { fields: { email: 'Enter a valid email address.' } });
  // Header injection guard: subjects are single-line.
  const subject = input.subject.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
  if (!subject || !input.text.trim() || !input.html.trim()) throw badRequest('The email is empty.');
  const tags = Object.entries(input.tags ?? {})
    .filter(([name, value]) => TAG_PATTERN.test(name) && TAG_PATTERN.test(value))
    .map(([name, value]) => ({ name, value }));
  return {
    from: config.from,
    to: to.data,
    subject,
    html: input.html,
    text: input.text,
    replyTo: input.replyTo === undefined ? config.replyTo : input.replyTo,
    tags,
    idempotencyKey: (input.idempotencyKey ?? `email/${randomHex(16)}`).slice(0, 256),
  };
}

/**
 * Sends one transactional email. Resolves when the provider accepted it; throws 400 for an invalid
 * recipient, 503 PROVIDER_NOT_CONFIGURED or 502 PROVIDER_ERROR.
 */
export async function sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
  const config = getMessagingConfig().email;
  if (!config.provider) {
    throw providerNotConfigured("Emails can't be sent right now. Please try again later.", { reason: 'EMAIL_NOT_CONFIGURED' });
  }
  const email = prepare(input, config);
  try {
    switch (config.provider) {
      case 'console':
        return sendViaConsole(email);
      case 'resend':
        if (!config.resend) throw new EmailProviderFailure(false, 'NOT_CONFIGURED');
        return await sendViaResend(config.resend, email, config.timeoutMs);
      case 'smtp':
        if (!config.smtp) throw new EmailProviderFailure(false, 'NOT_CONFIGURED');
        return await sendViaSmtp(config.smtp, email, config.timeoutMs);
      default:
        throw new EmailProviderFailure(false, 'UNKNOWN_PROVIDER');
    }
  } catch (error) {
    const errorCode = error instanceof EmailProviderFailure ? error.errorCode : 'UNEXPECTED';
    logger.warn({ provider: config.provider, errorCode, to: maskEmail(email.to), err: error instanceof EmailProviderFailure ? undefined : error }, 'Email provider did not accept the message');
    throw providerError(EMAIL_SEND_FAILED, { reason: 'EMAIL_NOT_SENT' }, error);
  }
}
