/**
 * Request validation & pagination helpers (ARCHITECTURE.md §3).
 *
 *   const params = parseParams(idParamsSchema, req);
 *   const query = parseQuery(pageQuerySchema.extend({ status: z.enum(OrderStatus).optional() }), req);
 *   const body = parseBody(createThingSchema, req);
 *   const { skip, take } = pageArgs(query);
 *   return paginated(items, total, query);
 *
 * Every route validates params, query and body with zod through these helpers. Unknown object keys are
 * stripped (zod's default). Invalid input becomes 400 VALIDATION_ERROR with field details:
 *   { error: { code: "VALIDATION_ERROR", message, details: { source, fields: { "items.0.quantity": "..." }, issues } } }
 */
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';

import { AppError } from './errors';

// ---------------------------------------------------------------------------------------------------
// Friendlier default zod messages (schema-level custom messages always take precedence).
// ---------------------------------------------------------------------------------------------------

z.config({
  customError: (issue) => {
    switch (issue.code) {
      case 'invalid_type':
        if (issue.input === undefined || issue.input === null) return 'This field is required.';
        return undefined;
      case 'too_small': {
        const min = Number(issue.minimum);
        if (issue.origin === 'string') return min <= 1 ? 'This field is required.' : `Must be at least ${min} characters.`;
        if (issue.origin === 'array' || issue.origin === 'set') return `Select at least ${min}.`;
        if (issue.origin === 'number' || issue.origin === 'int') return issue.inclusive === false ? `Must be more than ${min}.` : `Must be at least ${min}.`;
        return undefined;
      }
      case 'too_big': {
        const max = Number(issue.maximum);
        if (issue.origin === 'string') return `Must be at most ${max} characters.`;
        if (issue.origin === 'array' || issue.origin === 'set') return `Select at most ${max}.`;
        if (issue.origin === 'number' || issue.origin === 'int') return issue.inclusive === false ? `Must be less than ${max}.` : `Must be at most ${max}.`;
        return undefined;
      }
      case 'invalid_format':
        if (issue.format === 'email') return 'Enter a valid email address.';
        if (issue.format === 'uuid' || issue.format === 'guid') return 'Invalid id.';
        if (issue.format === 'url') return 'Enter a valid URL.';
        return undefined;
      case 'invalid_value':
        if (Array.isArray(issue.values) && issue.values.length > 0 && issue.values.length <= 12) {
          return `Must be one of: ${issue.values.map(String).join(', ')}.`;
        }
        return undefined;
      default:
        return undefined;
    }
  },
});

// ---------------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------------

/** Where invalid input came from. */
export type InputSource = 'body' | 'query' | 'params' | 'headers' | 'multipart';

/** One validation problem (path joined with "."). */
export interface ValidationIssue {
  path: string;
  message: string;
  code: string;
}

/** `details` of a VALIDATION_ERROR produced from zod. */
export interface ValidationDetails {
  source?: InputSource;
  /** First message per field path - convenient for forms. */
  fields: Record<string, string>;
  issues: ValidationIssue[];
}

function humanizeField(path: string): string {
  const last = path.split('.').filter((p) => !/^\d+$/.test(p)).pop() ?? path;
  const words = last.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase().trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Input';
}

/** Converts a ZodError into a 400 VALIDATION_ERROR {@link AppError}. */
export function zodToAppError(error: z.ZodError, source?: InputSource): AppError {
  const issues: ValidationIssue[] = error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
    code: issue.code,
  }));
  const fields: Record<string, string> = {};
  for (const issue of issues) {
    const key = issue.path || '_';
    if (!(key in fields)) fields[key] = issue.message;
  }
  const first = issues[0];
  let message = 'Please check the details and try again.';
  if (first && issues.length === 1) {
    message = first.path ? `${humanizeField(first.path)}: ${first.message}` : first.message;
  } else if (first) {
    message = 'Please check the highlighted fields.';
  }
  const details: ValidationDetails = { fields, issues, ...(source ? { source } : {}) };
  return new AppError('VALIDATION_ERROR', message, { statusCode: 400, details });
}

/** Validates `value` with `schema`; throws 400 VALIDATION_ERROR on failure. */
export function parseWith<S extends z.ZodType>(schema: S, value: unknown, source?: InputSource): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw zodToAppError(result.error, source);
  return result.data;
}

/** Validates the JSON (or form-encoded) body. A missing body is treated as `{}`. */
export function parseBody<S extends z.ZodType>(schema: S, req: FastifyRequest): z.output<S> {
  return parseWith(schema, req.body ?? {}, 'body');
}

/** Validates the query string (values arrive as strings - use z.coerce / zQueryBoolean). */
export function parseQuery<S extends z.ZodType>(schema: S, req: FastifyRequest): z.output<S> {
  return parseWith(schema, req.query ?? {}, 'query');
}

/** Validates route params. */
export function parseParams<S extends z.ZodType>(schema: S, req: FastifyRequest): z.output<S> {
  return parseWith(schema, req.params ?? {}, 'params');
}

// ---------------------------------------------------------------------------------------------------
// Common schemas
// ---------------------------------------------------------------------------------------------------

/** UUID (our ids are UUIDv7). */
export const zId = z.uuid();

/** `{ id }` route params. */
export const idParamsSchema = z.object({ id: zId });

/** Whole PKR, non-negative (max 1 billion as a sanity bound). */
export const zRupees = z.number().int('Amounts must be whole rupees.').min(0).max(1_000_000_000);

/** Basis points 0..10000 (1000 = 10%). */
export const zBps = z.number().int().min(0).max(10_000);

/** Query-string boolean: accepts true/false/1/0/yes/no (z.coerce.boolean() would treat "false" as true). */
export const zQueryBoolean = z
  .enum(['true', 'false', '1', '0', 'yes', 'no'])
  .transform((value) => value === 'true' || value === '1' || value === 'yes');

/** Trimmed non-empty string with a maximum length. */
export const zText = (max = 200) => z.string().trim().min(1).max(max);

/** Optional trimmed string; empty strings become undefined. */
export const zOptionalText = (max = 2000) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => (value ? value : undefined));

/** Comma-separated list in a query string (`?ids=a,b,c`) → string[]. */
export const zCsv = z
  .string()
  .transform((value) => value.split(',').map((s) => s.trim()).filter(Boolean));

/** ISO-8601 date-time string → Date. */
export const zDateTime = z.iso.datetime({ offset: true }).transform((value) => new Date(value));

// ---------------------------------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------------------------------

/** `page` (1-based, default 1) and `pageSize` (default 20, max 100). Extend it for filters. */
export const pageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

/** Parsed pagination query. */
export type PageQuery = z.output<typeof pageQuerySchema>;

/** Standard paginated response. */
export interface Paginated<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

/** Prisma `skip`/`take` for a page. */
export function pageArgs(query: PageQuery): { skip: number; take: number } {
  return { skip: (query.page - 1) * query.pageSize, take: query.pageSize };
}

/** Builds the paginated response body. */
export function paginated<T>(items: T[], total: number, query: PageQuery): Paginated<T> {
  return { items, page: query.page, pageSize: query.pageSize, total, hasMore: query.page * query.pageSize < total };
}

/**
 * Runs a page query and a count in parallel and returns the paginated body.
 *
 *   return paginate(query, (args) => prisma.order.findMany({ where, ...args, orderBy }), () => prisma.order.count({ where }), toOrderDTO);
 */
export async function paginate<Row, Item = Row>(
  query: PageQuery,
  findMany: (args: { skip: number; take: number }) => Promise<Row[]>,
  count: () => Promise<number>,
  map?: (row: Row) => Item | Promise<Item>,
): Promise<Paginated<Item>> {
  const [rows, total] = await Promise.all([findMany(pageArgs(query)), count()]);
  const items = map ? await Promise.all(rows.map((row) => map(row))) : (rows as unknown as Item[]);
  return paginated(items, total, query);
}
