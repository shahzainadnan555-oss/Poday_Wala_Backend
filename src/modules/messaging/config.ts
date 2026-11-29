/**
 * Messaging provider configuration (SMS + transactional email) - OWNER: AUTH.
 *
 * Provider variables are parsed here with zod (src/config/env.ts only knows the SMS_PROVIDER /
 * EMAIL_PROVIDER switches and refuses "console" in production). Research and decisions:
 * docs/integrations/messaging.md §0 (D1 Veevo Tech primary, D2 Twilio fallback, D5 Resend + generic SMTP).
 *
 *   SMS_PROVIDER            console (dev only) | veevo | twilio
 *   SMS_FALLBACK_PROVIDER   veevo | twilio | empty            (used when the primary fails)
 *   VEEVO_*                 API key, sender/header ids, webhook path token, account id
 *   TWILIO_*                account SID, auth token (+ optional API key pair), messaging service SID or From
 *   EMAIL_PROVIDER          console (dev only) | resend | smtp
 *   EMAIL_FROM / EMAIL_REPLY_TO, RESEND_API_KEY, SMTP_HOST/PORT/SECURE/USER/PASSWORD
 *
 * The configuration is read lazily and re-parsed whenever the relevant variables change (tests set
 * process.env at runtime). In production a broken configuration stops the server at boot
 * ({@link assertMessagingConfigForBoot}); in development the provider is reported as "not configured".
 */
import { z } from 'zod';

import { env, readEnvSource } from '../../config/env';
import { logger } from '../../lib/logger';

/** SMS adapter keys (docs/integrations/messaging.md "Provider adapter keys"). */
export const SMS_PROVIDERS = ['console', 'veevo', 'twilio'] as const;
/** An SMS adapter key. */
export type SmsProviderKey = (typeof SMS_PROVIDERS)[number];

/** Email adapter keys. */
export const EMAIL_PROVIDERS = ['console', 'resend', 'smtp'] as const;
/** An email adapter key. */
export type EmailProviderKey = (typeof EMAIL_PROVIDERS)[number];

/** Veevo Tech SMS API v3 (primary, local Pakistani routes). */
export interface VeevoConfig {
  apiKey: string;
  /** `sendernum` - the sender/short code Veevo assigns to our OTP route (empty = account default). */
  senderId: string | null;
  /** `header` - whitelisted header id for shared short codes (only if Veevo assigns one). */
  headerId: string | null;
  baseUrl: string;
  /** Secret path segment of the delivery-report webhook (null = DLR webhook disabled). */
  webhookToken: string | null;
  /** Optional numeric account id cross-checked against DLR `ACCOUNT_ID`. */
  accountId: string | null;
}

/** Twilio Programmable Messaging (fallback, international route). */
export interface TwilioConfig {
  accountSid: string;
  /** Primary Auth Token - REST auth (if no API key) and the key for webhook signatures. */
  authToken: string | null;
  apiKeySid: string | null;
  apiKeySecret: string | null;
  messagingServiceSid: string | null;
  from: string | null;
  baseUrl: string;
}

/** Resend HTTP API. */
export interface ResendConfig {
  apiKey: string;
  baseUrl: string;
}

/** Generic SMTP (nodemailer). */
export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string | null;
  password: string | null;
}

/** Effective SMS configuration. */
export interface SmsConfig {
  /** Primary adapter, or null when the configured primary is unusable. */
  primary: SmsProviderKey | null;
  /** Fallback adapter (never "console"), or null. */
  fallback: SmsProviderKey | null;
  veevo: VeevoConfig | null;
  twilio: TwilioConfig | null;
  /** HTTP timeout per provider call (ms). */
  timeoutMs: number;
}

/** Effective email configuration. */
export interface EmailConfig {
  provider: EmailProviderKey | null;
  /** RFC 5322 From, e.g. "Poday Wala <no-reply@mail.example.pk>". */
  from: string;
  replyTo: string | null;
  resend: ResendConfig | null;
  smtp: SmtpConfig | null;
  timeoutMs: number;
}

/** Parsed messaging configuration plus human-readable problems (misconfigurations). */
export interface MessagingConfig {
  sms: SmsConfig;
  email: EmailConfig;
  /** Problems that make a selected provider unusable (fatal in production). */
  problems: string[];
  /** Non-fatal notes (e.g. delivery-report webhooks disabled). */
  warnings: string[];
}

const ENV_KEYS = [
  'SMS_PROVIDER',
  'SMS_FALLBACK_PROVIDER',
  'SMS_HTTP_TIMEOUT_MS',
  'VEEVO_API_KEY',
  'VEEVO_SENDER_ID',
  'VEEVO_HEADER_ID',
  'VEEVO_API_BASE_URL',
  'VEEVO_WEBHOOK_TOKEN',
  'VEEVO_ACCOUNT_ID',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_API_KEY_SID',
  'TWILIO_API_KEY_SECRET',
  'TWILIO_MESSAGING_SERVICE_SID',
  'TWILIO_FROM',
  'TWILIO_API_BASE_URL',
  'EMAIL_PROVIDER',
  'EMAIL_FROM',
  'EMAIL_REPLY_TO',
  'EMAIL_HTTP_TIMEOUT_MS',
  'RESEND_API_KEY',
  'RESEND_API_BASE_URL',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_SECURE',
  'SMTP_USER',
  'SMTP_PASSWORD',
] as const;

const optional = z.string().trim().min(1).optional();
const url = (fallback: string) => z.url({ protocol: /^https?$/ }).default(fallback).transform((value) => value.replace(/\/+$/, ''));

const RawSchema = z.object({
  SMS_PROVIDER: z.string().trim().toLowerCase().default('console'),
  SMS_FALLBACK_PROVIDER: z.string().trim().toLowerCase().optional(),
  SMS_HTTP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),
  VEEVO_API_KEY: z.string().trim().min(8).max(100).optional(),
  VEEVO_SENDER_ID: z.string().trim().min(1).max(20).optional(),
  VEEVO_HEADER_ID: z.string().trim().min(1).max(40).optional(),
  VEEVO_API_BASE_URL: url('https://api.veevotech.com/v3'),
  VEEVO_WEBHOOK_TOKEN: z.string().trim().min(32, 'VEEVO_WEBHOOK_TOKEN must be at least 32 characters (openssl rand -base64 32 | tr "+/" "-_")').regex(/^[A-Za-z0-9_-]+$/, 'VEEVO_WEBHOOK_TOKEN must be URL-safe (base64url)').optional(),
  VEEVO_ACCOUNT_ID: z.string().trim().regex(/^\d{1,20}$/, 'VEEVO_ACCOUNT_ID must be numeric').optional(),
  TWILIO_ACCOUNT_SID: z.string().trim().regex(/^AC[0-9a-fA-F]{32}$/, 'TWILIO_ACCOUNT_SID must look like AC + 32 hex characters').optional(),
  TWILIO_AUTH_TOKEN: optional,
  TWILIO_API_KEY_SID: z.string().trim().regex(/^SK[0-9a-fA-F]{32}$/, 'TWILIO_API_KEY_SID must look like SK + 32 hex characters').optional(),
  TWILIO_API_KEY_SECRET: optional,
  TWILIO_MESSAGING_SERVICE_SID: z.string().trim().regex(/^MG[0-9a-fA-F]{32}$/, 'TWILIO_MESSAGING_SERVICE_SID must look like MG + 32 hex characters').optional(),
  TWILIO_FROM: z.string().trim().min(1).max(20).optional(),
  TWILIO_API_BASE_URL: url('https://api.twilio.com/2010-04-01'),
  EMAIL_PROVIDER: z.string().trim().toLowerCase().default('console'),
  EMAIL_FROM: z.string().trim().min(3).max(200).optional(),
  EMAIL_REPLY_TO: z.email().optional(),
  EMAIL_HTTP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),
  RESEND_API_KEY: z.string().trim().min(8).optional(),
  RESEND_API_BASE_URL: url('https://api.resend.com'),
  SMTP_HOST: optional,
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: z.stringbool().optional(),
  SMTP_USER: optional,
  SMTP_PASSWORD: optional,
});

/** Development "From" used by the console email provider. */
export const DEV_EMAIL_FROM = 'Poday Wala <no-reply@podaywala.local>';

/** A From header: "Name <addr@domain>" or a bare address. */
const FROM_PATTERN = /^(?:[^<>\r\n]{1,100}\s<[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)$/;

function isSmsProvider(value: string): value is SmsProviderKey {
  return (SMS_PROVIDERS as readonly string[]).includes(value);
}

function isEmailProvider(value: string): value is EmailProviderKey {
  return (EMAIL_PROVIDERS as readonly string[]).includes(value);
}

/** Parses a messaging configuration from an environment source. Pure - exported for tests. */
export function parseMessagingConfig(source: Record<string, string>, isProduction: boolean): MessagingConfig {
  const problems: string[] = [];
  const warnings: string[] = [];
  const result = RawSchema.safeParse(source);
  if (!result.success) {
    for (const issue of result.error.issues) problems.push(`${issue.path.join('.') || '(root)'}: ${issue.message}`);
  }
  // Ignore only the invalid variables (reported above) so one typo does not disable every provider.
  const invalidKeys = new Set(result.success ? [] : result.error.issues.map((issue) => String(issue.path[0])));
  const raw = result.success ? result.data : RawSchema.parse(Object.fromEntries(Object.entries(source).filter(([key]) => !invalidKeys.has(key))));

  // ---- SMS adapters ----
  const veevo: VeevoConfig | null = raw.VEEVO_API_KEY
    ? {
        apiKey: raw.VEEVO_API_KEY,
        senderId: raw.VEEVO_SENDER_ID ?? null,
        headerId: raw.VEEVO_HEADER_ID ?? null,
        baseUrl: raw.VEEVO_API_BASE_URL,
        webhookToken: raw.VEEVO_WEBHOOK_TOKEN ?? null,
        accountId: raw.VEEVO_ACCOUNT_ID ?? null,
      }
    : null;

  let twilio: TwilioConfig | null = null;
  if (raw.TWILIO_ACCOUNT_SID) {
    const hasKeyPair = Boolean(raw.TWILIO_API_KEY_SID && raw.TWILIO_API_KEY_SECRET);
    if (!raw.TWILIO_AUTH_TOKEN && !hasKeyPair) {
      problems.push('Twilio needs TWILIO_AUTH_TOKEN (or TWILIO_API_KEY_SID + TWILIO_API_KEY_SECRET)');
    } else if (!raw.TWILIO_MESSAGING_SERVICE_SID && !raw.TWILIO_FROM) {
      problems.push('Twilio needs TWILIO_MESSAGING_SERVICE_SID (preferred) or TWILIO_FROM');
    } else {
      twilio = {
        accountSid: raw.TWILIO_ACCOUNT_SID,
        authToken: raw.TWILIO_AUTH_TOKEN ?? null,
        apiKeySid: hasKeyPair ? (raw.TWILIO_API_KEY_SID ?? null) : null,
        apiKeySecret: hasKeyPair ? (raw.TWILIO_API_KEY_SECRET ?? null) : null,
        messagingServiceSid: raw.TWILIO_MESSAGING_SERVICE_SID ?? null,
        from: raw.TWILIO_FROM ?? null,
        baseUrl: raw.TWILIO_API_BASE_URL,
      };
      if (!twilio.authToken) warnings.push('TWILIO_AUTH_TOKEN is not set: Twilio delivery reports cannot be verified and are disabled');
    }
  }

  const configured = (key: SmsProviderKey): boolean => (key === 'console' ? !isProduction : key === 'veevo' ? veevo !== null : twilio !== null);

  let primary: SmsProviderKey | null = null;
  if (!isSmsProvider(raw.SMS_PROVIDER)) {
    problems.push(`SMS_PROVIDER must be one of: ${SMS_PROVIDERS.join(', ')} (got "${raw.SMS_PROVIDER}")`);
  } else if (!configured(raw.SMS_PROVIDER)) {
    problems.push(
      raw.SMS_PROVIDER === 'console'
        ? 'SMS_PROVIDER=console is not allowed in production'
        : `SMS_PROVIDER=${raw.SMS_PROVIDER} but its variables are missing (${raw.SMS_PROVIDER === 'veevo' ? 'VEEVO_API_KEY' : 'TWILIO_*'})`,
    );
  } else {
    primary = raw.SMS_PROVIDER;
  }

  let fallback: SmsProviderKey | null = null;
  if (raw.SMS_FALLBACK_PROVIDER) {
    const value = raw.SMS_FALLBACK_PROVIDER;
    if (!isSmsProvider(value) || value === 'console') {
      problems.push(`SMS_FALLBACK_PROVIDER must be veevo or twilio (got "${value}")`);
    } else if (value === raw.SMS_PROVIDER) {
      warnings.push('SMS_FALLBACK_PROVIDER equals SMS_PROVIDER; the fallback is ignored');
    } else if (!configured(value)) {
      problems.push(`SMS_FALLBACK_PROVIDER=${value} but its variables are missing`);
    } else {
      fallback = value;
    }
  }
  if (veevo && !veevo.webhookToken && (primary === 'veevo' || fallback === 'veevo')) {
    warnings.push('VEEVO_WEBHOOK_TOKEN is not set: Veevo delivery reports are disabled');
  }

  // ---- Email ----
  let emailProvider: EmailProviderKey | null = null;
  let resend: ResendConfig | null = null;
  let smtp: SmtpConfig | null = null;
  const from = raw.EMAIL_FROM ?? (isProduction ? '' : DEV_EMAIL_FROM);
  if (raw.EMAIL_FROM && !FROM_PATTERN.test(raw.EMAIL_FROM)) problems.push('EMAIL_FROM must look like "Poday Wala <no-reply@mail.your-domain.pk>"');

  if (!isEmailProvider(raw.EMAIL_PROVIDER)) {
    problems.push(`EMAIL_PROVIDER must be one of: ${EMAIL_PROVIDERS.join(', ')} (got "${raw.EMAIL_PROVIDER}")`);
  } else if (raw.EMAIL_PROVIDER === 'console') {
    if (isProduction) problems.push('EMAIL_PROVIDER=console is not allowed in production');
    else emailProvider = 'console';
  } else {
    if (!raw.EMAIL_FROM) problems.push(`EMAIL_FROM is required when EMAIL_PROVIDER=${raw.EMAIL_PROVIDER}`);
    if (raw.EMAIL_PROVIDER === 'resend') {
      if (!raw.RESEND_API_KEY) problems.push('RESEND_API_KEY is required when EMAIL_PROVIDER=resend');
      else resend = { apiKey: raw.RESEND_API_KEY, baseUrl: raw.RESEND_API_BASE_URL };
    } else {
      if (!raw.SMTP_HOST) problems.push('SMTP_HOST is required when EMAIL_PROVIDER=smtp');
      else if (Boolean(raw.SMTP_USER) !== Boolean(raw.SMTP_PASSWORD)) problems.push('Set both SMTP_USER and SMTP_PASSWORD (or neither)');
      else {
        smtp = {
          host: raw.SMTP_HOST,
          port: raw.SMTP_PORT,
          // nodemailer: `secure` should be true only for port 465 (implicit TLS); 587 upgrades with STARTTLS.
          secure: raw.SMTP_SECURE ?? raw.SMTP_PORT === 465,
          user: raw.SMTP_USER ?? null,
          password: raw.SMTP_PASSWORD ?? null,
        };
      }
    }
    if (raw.EMAIL_FROM && FROM_PATTERN.test(raw.EMAIL_FROM) && (resend || smtp)) emailProvider = raw.EMAIL_PROVIDER;
  }

  return {
    sms: { primary, fallback, veevo, twilio, timeoutMs: raw.SMS_HTTP_TIMEOUT_MS },
    email: { provider: emailProvider, from, replyTo: raw.EMAIL_REPLY_TO ?? null, resend, smtp, timeoutMs: raw.EMAIL_HTTP_TIMEOUT_MS },
    problems,
    warnings,
  };
}

let cached: { fingerprint: string; config: MessagingConfig } | null = null;

/** The current messaging configuration (re-parsed when the relevant environment variables change). */
export function getMessagingConfig(): MessagingConfig {
  const source = readEnvSource();
  const picked: Record<string, string> = {};
  for (const key of ENV_KEYS) {
    const value = source[key];
    if (value !== undefined) picked[key] = value;
  }
  const fingerprint = JSON.stringify(picked);
  if (cached && cached.fingerprint === fingerprint) return cached.config;
  const config = parseMessagingConfig(picked, env.isProduction);
  cached = { fingerprint, config };
  for (const problem of config.problems) logger.warn({ problem }, 'Messaging configuration problem');
  for (const warning of config.warnings) logger.info({ warning }, 'Messaging configuration note');
  return config;
}

/**
 * Called once when the messaging routes are registered. In production a misconfigured SMS or email
 * provider stops the server (fail fast instead of failing every sign-in later).
 */
export function assertMessagingConfigForBoot(): void {
  const config = getMessagingConfig();
  if (env.isProduction && config.problems.length > 0) {
    throw new Error(`Invalid messaging configuration:\n  - ${config.problems.join('\n  - ')}`);
  }
}

/** True when SMS can be sent through a real (non-console) provider. */
export function smsIsLive(config: MessagingConfig = getMessagingConfig()): boolean {
  return [config.sms.primary, config.sms.fallback].some((key) => key !== null && key !== 'console');
}

/** True when email is delivered by a real (non-console) provider. */
export function emailIsLive(config: MessagingConfig = getMessagingConfig()): boolean {
  return config.email.provider !== null && config.email.provider !== 'console';
}
