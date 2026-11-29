/**
 * Central error handling - every error becomes `{ error: { code, message, details? } }` (ARCHITECTURE.md §3).
 *
 * - AppError                → its status / code / message / details
 * - ZodError                → 400 VALIDATION_ERROR with field details
 * - Prisma P2002            → 409 CONFLICT (details.fields)    P2025 → 404 NOT_FOUND
 *   Prisma P2003            → 409 CONFLICT                     P2034 → 409 CONFLICT (retry)
 * - Fastify/plugin 4xx      → mapped status with a safe message (e.g. 413 PAYLOAD_TOO_LARGE)
 * - anything else           → 500 INTERNAL; internals are logged, never returned (in development the
 *                             error name/message is added under details.debug)
 * - unknown routes          → 404 NOT_FOUND (rate limited)
 */
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { z } from 'zod';

import { env } from '../config/env';
import { isPrismaError, uniqueViolationFields } from '../lib/db';
import { AppError, errorBody, type ErrorBody } from '../lib/errors';
import { zodToAppError } from '../lib/http';
import { MAX_UPLOAD_BYTES } from './body-parsers';

interface ErrorResponse {
  statusCode: number;
  body: ErrorBody;
  headers?: Record<string, string>;
  /** How the error is logged: unexpected faults at error (with stack), 5xx AppErrors at warn, 4xx at info. */
  logLevel: 'error' | 'warn' | 'info';
}

function isZodError(error: unknown): error is z.ZodError {
  return error instanceof z.ZodError || (error instanceof Error && error.name === 'ZodError' && Array.isArray((error as { issues?: unknown }).issues));
}

function fromAppError(error: AppError): ErrorResponse {
  return {
    statusCode: error.statusCode,
    body: error.toJSON(),
    ...(error.headers ? { headers: error.headers } : {}),
    logLevel: error.statusCode >= 500 ? (error.code === 'INTERNAL' ? 'error' : 'warn') : 'info',
  };
}

const FASTIFY_MESSAGES: Record<string, string> = {
  FST_REQ_FILE_TOO_LARGE: `This file is larger than ${MAX_UPLOAD_BYTES / (1024 * 1024)} MB. Please choose a smaller one.`,
  FST_FILES_LIMIT: 'Too many files in one upload.',
  FST_PARTS_LIMIT: 'Too many parts in this upload.',
  FST_FIELDS_LIMIT: 'Too many form fields in this upload.',
  FST_ERR_CTP_BODY_TOO_LARGE: 'The request is too large.',
  FST_INVALID_MULTIPART_CONTENT_TYPE: 'This request must be sent as multipart/form-data.',
  FST_ERR_CTP_INVALID_MEDIA_TYPE: 'Unsupported content type.',
  FST_ERR_CTP_EMPTY_JSON_BODY: 'The request body is empty.',
  FST_ERR_CTP_INVALID_JSON_BODY: 'The request body is not valid JSON.',
  FST_PROTO_VIOLATION: 'Invalid form field name.',
};

function codeForStatus(status: number): string {
  switch (status) {
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'CONFLICT';
    case 413:
      return 'PAYLOAD_TOO_LARGE';
    case 429:
      return 'RATE_LIMITED';
    default:
      return 'VALIDATION_ERROR';
  }
}

/** Maps any thrown value to an HTTP error response. Exported for tests. */
export function toErrorResponse(error: unknown): ErrorResponse {
  if (error instanceof AppError) return fromAppError(error);
  if (isZodError(error)) return fromAppError(zodToAppError(error));

  if (isPrismaError(error)) {
    switch (error.code) {
      case 'P2002': {
        const fields = uniqueViolationFields(error);
        return {
          statusCode: 409,
          body: errorBody('CONFLICT', 'This already exists.', fields.length ? { fields } : undefined),
          logLevel: 'info',
        };
      }
      case 'P2025':
        return { statusCode: 404, body: errorBody('NOT_FOUND', "We couldn't find what you were looking for."), logLevel: 'info' };
      case 'P2003':
        return { statusCode: 409, body: errorBody('CONFLICT', 'This item is linked to other records and cannot be changed this way.'), logLevel: 'info' };
      case 'P2034':
        return { statusCode: 409, body: errorBody('CONFLICT', 'Someone else changed this at the same time. Please try again.'), logLevel: 'info' };
      default:
        break;
    }
  }

  const fastifyError = error as Partial<FastifyError> | null;
  const status = typeof fastifyError?.statusCode === 'number' ? fastifyError.statusCode : 500;
  if (status >= 400 && status < 500) {
    const code = codeForStatus(status);
    const message =
      (fastifyError?.code && FASTIFY_MESSAGES[fastifyError.code]) ||
      (code === 'VALIDATION_ERROR' ? 'The request is not valid.' : code === 'NOT_FOUND' ? "We couldn't find what you were looking for." : 'The request could not be processed.');
    return { statusCode: status, body: errorBody(code, message), logLevel: 'info' };
  }

  const debug =
    !env.isProduction && error instanceof Error ? { debug: { name: error.name, message: error.message } } : undefined;
  return {
    statusCode: 500,
    body: errorBody('INTERNAL', 'Something went wrong on our side. Please try again.', debug),
    logLevel: 'error',
  };
}

export default fp(
  async function errorHandlerPlugin(app) {
    app.setErrorHandler(function handleError(error: unknown, req: FastifyRequest, reply: FastifyReply) {
      const response = toErrorResponse(error);
      if (response.logLevel === 'error') {
        req.log.error({ err: error }, 'Request failed');
      } else if (response.logLevel === 'warn') {
        req.log.warn({ err: error, errorCode: response.body.error.code, statusCode: response.statusCode }, response.body.error.message);
      } else {
        req.log.info({ errorCode: response.body.error.code, statusCode: response.statusCode }, response.body.error.message);
      }
      if (reply.sent) return;
      if (response.headers) void reply.headers(response.headers);
      void reply.code(response.statusCode).type('application/json; charset=utf-8').send(response.body);
    });

    app.setNotFoundHandler({ preHandler: app.rateLimit() }, function handleNotFound(_req: FastifyRequest, reply: FastifyReply) {
      void reply.code(404).send(errorBody('NOT_FOUND', "This endpoint doesn't exist."));
    });
  },
  { name: 'poday-wala-error-handler', dependencies: ['poday-wala-rate-limit'] },
);
