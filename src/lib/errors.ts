/**
 * Application errors (ARCHITECTURE.md §3). Every error response has the shape
 * `{ error: { code, message, details? } }` with a human-friendly, user-safe `message`.
 *
 * Throw an {@link AppError} (or use a helper such as {@link notFound}) anywhere in a request; the central
 * error handler (src/plugins/error-handler.ts) turns it into the JSON response. Any other error becomes
 * a 500 INTERNAL without leaking internals.
 */

/** Error codes defined by the API contract, plus a few transport-level ones. */
export const ERROR_STATUS = {
  VALIDATION_ERROR: 400,
  UNAUTHORIZED: 401,
  INSUFFICIENT_CREDITS: 402,
  FORBIDDEN: 403,
  PHONE_VERIFICATION_REQUIRED: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  RATE_LIMITED: 429,
  INTERNAL: 500,
  PROVIDER_ERROR: 502,
  PROVIDER_NOT_CONFIGURED: 503,
} as const;

/** A known error code. */
export type KnownErrorCode = keyof typeof ERROR_STATUS;
/** Error code: a known one or a module-specific UPPER_SNAKE_CASE code (e.g. "PAYMENT_EXPIRED"). */
export type ErrorCode = KnownErrorCode | (string & {});

/** JSON body of every error response. */
export interface ErrorBody {
  error: { code: ErrorCode; message: string; details?: unknown };
}

/** Options for {@link AppError}. */
export interface AppErrorOptions {
  /** HTTP status; defaults to the status of a known code, else 400. */
  statusCode?: number;
  /** Extra machine-readable information (field errors, ids, retry hints). Must be safe to expose. */
  details?: unknown;
  /** Underlying error (logged, never sent to clients). */
  cause?: unknown;
  /** Extra response headers (e.g. Retry-After). */
  headers?: Record<string, string>;
}

/** An expected, user-facing error. `message` is always safe to show to users. */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly details?: unknown;
  readonly headers?: Record<string, string>;

  constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = options.statusCode ?? (ERROR_STATUS as Record<string, number>)[code] ?? 400;
    if (options.details !== undefined) this.details = options.details;
    if (options.headers !== undefined) this.headers = options.headers;
  }

  /** The JSON body sent to the client. */
  toJSON(): ErrorBody {
    return errorBody(this.code, this.message, this.details);
  }
}

/** True when `error` is an {@link AppError}. */
export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

/** Builds an error response body. */
export function errorBody(code: ErrorCode, message: string, details?: unknown): ErrorBody {
  return details === undefined ? { error: { code, message } } : { error: { code, message, details } };
}

/** 400 VALIDATION_ERROR - the request is malformed or fails a business validation. */
export function badRequest(message = 'Please check the details and try again.', details?: unknown): AppError {
  return new AppError('VALIDATION_ERROR', message, { statusCode: 400, details });
}

/** Alias of {@link badRequest}. */
export const validationError = badRequest;

/** 401 UNAUTHORIZED - missing, invalid or expired credentials. */
export function unauthorized(message = 'Please sign in to continue.', details?: unknown): AppError {
  return new AppError('UNAUTHORIZED', message, { statusCode: 401, details });
}

/** 403 FORBIDDEN - authenticated but not allowed. */
export function forbidden(message = "You don't have permission to do that.", details?: unknown): AppError {
  return new AppError('FORBIDDEN', message, { statusCode: 403, details });
}

/** 403 PHONE_VERIFICATION_REQUIRED - the app routes the user to /onboarding/verify-phone. */
export function phoneVerificationRequired(message = 'Please verify your mobile number to continue.'): AppError {
  return new AppError('PHONE_VERIFICATION_REQUIRED', message, { statusCode: 403 });
}

/** 404 NOT_FOUND. Use it also for resources the caller may not see (avoids leaking existence). */
export function notFound(message = "We couldn't find what you were looking for.", details?: unknown): AppError {
  return new AppError('NOT_FOUND', message, { statusCode: 404, details });
}

/** 409 CONFLICT - duplicate or state conflict (e.g. already paid, already exists). */
export function conflict(message = 'This conflicts with the current state. Please refresh and try again.', details?: unknown): AppError {
  return new AppError('CONFLICT', message, { statusCode: 409, details });
}

/** 402 INSUFFICIENT_CREDITS - e.g. no AI generation credits left. */
export function insufficientCredits(message = "You don't have enough credits for this.", details?: unknown): AppError {
  return new AppError('INSUFFICIENT_CREDITS', message, { statusCode: 402, details });
}

/** 413 PAYLOAD_TOO_LARGE - upload or body over the limit. */
export function payloadTooLarge(message = 'This file is too large.', details?: unknown): AppError {
  return new AppError('PAYLOAD_TOO_LARGE', message, { statusCode: 413, details });
}

/** 429 RATE_LIMITED. `retryAfterSeconds` is sent in details and as the Retry-After header. */
export function rateLimited(message = 'Too many requests. Please wait a moment and try again.', retryAfterSeconds?: number): AppError {
  const seconds = retryAfterSeconds === undefined ? undefined : Math.max(1, Math.ceil(retryAfterSeconds));
  return new AppError('RATE_LIMITED', message, {
    statusCode: 429,
    details: seconds === undefined ? undefined : { retryAfterSeconds: seconds },
    headers: seconds === undefined ? undefined : { 'retry-after': String(seconds) },
  });
}

/** 503 PROVIDER_NOT_CONFIGURED - an external provider (payments, SMS, AI, Google) is not set up. */
export function providerNotConfigured(message = 'This service is not available yet. Please try again later.', details?: unknown): AppError {
  return new AppError('PROVIDER_NOT_CONFIGURED', message, { statusCode: 503, details });
}

/** 502 PROVIDER_ERROR - an external provider rejected or failed the request. */
export function providerError(message = 'Our partner service could not complete the request. Please try again.', details?: unknown, cause?: unknown): AppError {
  return new AppError('PROVIDER_ERROR', message, { statusCode: 502, details, cause });
}

/** 500 INTERNAL with a safe message (the cause is logged, never returned). */
export function internalError(message = 'Something went wrong on our side. Please try again.', cause?: unknown): AppError {
  return new AppError('INTERNAL', message, { statusCode: 500, cause });
}
