/**
 * Application logger (pino). Shared by Fastify (`app.log`, `req.log`) and by code that runs outside a
 * request (jobs, services, seeds).
 *
 * Security (ARCHITECTURE.md §2 rule 7): passwords, OTPs, tokens, card data and provider secrets are
 * redacted by key name at any depth up to 3, and sensitive query parameters are stripped from logged
 * URLs. Never put secrets into log *messages* (strings are not redacted) - log them as fields, or not at all.
 */
import { createRequire } from 'node:module';
import pino, { type Logger, type LoggerOptions } from 'pino';

import { env } from '../config/env';

/** Object keys whose values are always replaced by "[REDACTED]" in logs. */
export const REDACTED_KEYS = [
  // auth
  'authorization',
  'cookie',
  'password',
  'newPassword',
  'currentPassword',
  'confirmPassword',
  'passwordHash',
  'code',
  'otp',
  'codeHash',
  'token',
  'accessToken',
  'refreshToken',
  'refreshTokenHash',
  'idToken',
  'id_token',
  'access_token',
  'refresh_token',
  // payments (JazzCash / Easypaisa / cards)
  'pp_Password',
  'pp_SecureHash',
  'pp_CustomerCardNumber',
  'pp_CustomerCardCvv',
  'pp_CustomerCardExpiry',
  'merchantHashedReq',
  'hashKey',
  'integritySalt',
  'cardNumber',
  'card_number',
  'pan',
  'cvv',
  'cvc',
  'cvv2',
  // secrets & keys
  'apiKey',
  'api_key',
  'apikey',
  'secret',
  'clientSecret',
  'client_secret',
  'secretAccessKey',
  'privateKey',
  'private_key',
  'webhookSecret',
  // personal data stored encrypted
  'cnicNumber',
  'payoutIban',
] as const;

/** Header names (lowercase) that are redacted wherever request/response headers are logged. */
const REDACTED_HEADERS = ['authorization', 'cookie', 'set-cookie', 'x-api-key', 'idempotency-key'];

function buildRedactPaths(): string[] {
  const paths = new Set<string>();
  for (const key of REDACTED_KEYS) {
    paths.add(key);
    paths.add(`*.${key}`);
    paths.add(`*.*.${key}`);
    paths.add(`*.*.*.${key}`);
  }
  for (const header of REDACTED_HEADERS) {
    for (const prefix of ['req.headers', 'res.headers', 'headers', 'request.headers', 'response.headers']) {
      paths.add(`${prefix}["${header}"]`);
    }
  }
  return [...paths];
}

/** Query-string parameters whose values are removed from logged URLs. */
const SENSITIVE_QUERY_KEYS = new Set([
  't',
  'token',
  'sig',
  'signature',
  'code',
  'otp',
  'key',
  'apikey',
  'api_key',
  'access_token',
  'refresh_token',
  'id_token',
  'idtoken',
  'pp_securehash',
  'pp_password',
]);

/** Returns `url` with the values of sensitive query parameters replaced by "[REDACTED]". */
export function redactUrl(url: string | undefined): string | undefined {
  if (!url) return url;
  const q = url.indexOf('?');
  if (q === -1) return url;
  try {
    const params = new URLSearchParams(url.slice(q + 1));
    let changed = false;
    for (const name of [...params.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(name.toLowerCase())) {
        params.set(name, '[REDACTED]');
        changed = true;
      }
    }
    return changed ? `${url.slice(0, q)}?${params.toString()}` : url;
  } catch {
    return url.slice(0, q);
  }
}

type LoggableRequest = {
  method?: string;
  url?: string;
  ip?: string;
  host?: string;
  hostname?: string;
  id?: string;
};

/** Request serializer used by Fastify's "incoming request" / "request completed" logs. */
function serializeRequest(req: LoggableRequest) {
  return {
    method: req.method,
    url: redactUrl(req.url),
    host: req.host ?? req.hostname,
    remoteAddress: req.ip,
  };
}

function serializeResponse(reply: { statusCode?: number }) {
  return { statusCode: reply.statusCode };
}

/**
 * Error serializer: pino's standard one, but the error's `code` is moved to `errorCode` so the generic
 * `code` redaction (OTP / email codes) does not hide error codes such as P2002 or VALIDATION_ERROR.
 */
function serializeError(err: unknown) {
  if (!(err instanceof Error)) return err;
  const out = pino.stdSerializers.err(err) as unknown as Record<string, unknown>;
  if ('code' in out) {
    out.errorCode = out.code;
    delete out.code;
  }
  return out;
}

function prettyTransportAvailable(): boolean {
  try {
    createRequire(import.meta.url).resolve('pino-pretty');
    return true;
  } catch {
    return false;
  }
}

/** Builds the pino options used by {@link logger} (exported for tests). */
export function buildLoggerOptions(): LoggerOptions {
  return {
    level: env.LOG_LEVEL,
    base: { service: 'poday-wala-api' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: buildRedactPaths(), censor: '[REDACTED]' },
    serializers: {
      req: serializeRequest,
      res: serializeResponse,
      err: serializeError,
      error: serializeError,
    },
  };
}

function createLogger(): Logger {
  const options = buildLoggerOptions();
  if (env.LOG_PRETTY && env.LOG_LEVEL !== 'silent' && prettyTransportAvailable()) {
    return pino({
      ...options,
      transport: {
        target: 'pino-pretty',
        options: { translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname,service', singleLine: false },
      },
    });
  }
  return pino(options);
}

/** The root logger. Prefer `req.log` inside request handlers (it carries the request id). */
export const logger: Logger = createLogger();

export type { Logger };
