/**
 * Audit trail (AuditLog). Record every security-relevant event and every admin mutation:
 *
 *   await audit({ actorUserId: me.id, action: 'user.suspend', entityType: 'User', entityId: user.id,
 *                 before: { status: user.status }, after: { status: 'SUSPENDED' }, req });
 *
 * Pass a transaction client as the second argument to make the audit row part of the same unit of
 * work. `before` / `after` are sanitized: secrets and hashes are dropped and CNIC/IBAN are masked.
 * Errors propagate to the caller (an audit failure must not be silently ignored).
 */
import { prisma, Prisma, type Db } from './db';
import { maskCnic, maskIban } from './mask';

/** Minimal request shape used for IP / user agent (a FastifyRequest satisfies it). */
export interface AuditRequestLike {
  ip?: string;
  headers?: Record<string, string | string[] | undefined>;
}

/** Input of {@link audit}. */
export interface AuditInput {
  actorUserId?: string | null;
  /** Dotted verb, e.g. "auth.password.reset", "settings.update", "verification.approve". */
  action: string;
  /** Model name, e.g. "User", "Payment". */
  entityType: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
  req?: AuditRequestLike | null;
  /** Overrides when no request is available. */
  ip?: string | null;
  userAgent?: string | null;
}

const DROP_KEYS = new Set([
  'password',
  'newpassword',
  'currentpassword',
  'passwordhash',
  'refreshtoken',
  'refreshtokenhash',
  'accesstoken',
  'token',
  'idtoken',
  'code',
  'codehash',
  'otp',
  'secret',
  'apikey',
  'pp_securehash',
  'pp_password',
  'cardnumber',
  'cvv',
]);

function sanitize(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (depth > 8) return '[…]';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      const lower = key.toLowerCase();
      if (DROP_KEYS.has(lower)) {
        out[key] = '[REDACTED]';
      } else if (lower === 'cnicnumber' || lower === 'cnic') {
        out[key] = typeof inner === 'string' && !inner.startsWith('enc:') ? maskCnic(inner) : '[ENCRYPTED]';
      } else if (lower === 'payoutiban' || lower === 'iban') {
        out[key] = typeof inner === 'string' && !inner.startsWith('enc:') ? maskIban(inner) : '[ENCRYPTED]';
      } else if (inner !== undefined) {
        out[key] = sanitize(inner, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

/** Deep-copies a value into audit-safe JSON (secrets removed, CNIC/IBAN masked, dates as ISO strings). */
export function sanitizeForAudit(value: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull {
  const clean = sanitize(value, 0);
  return clean === null ? Prisma.DbNull : (clean as Prisma.InputJsonValue);
}

function header(req: AuditRequestLike | null | undefined, name: string): string | null {
  const value = req?.headers?.[name];
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

/** Writes one AuditLog row. */
export async function audit(input: AuditInput, db: Db = prisma): Promise<void> {
  const userAgent = input.userAgent ?? header(input.req, 'user-agent');
  await db.auditLog.create({
    data: {
      actorUserId: input.actorUserId ?? null,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId ?? null,
      before: input.before === undefined ? Prisma.DbNull : sanitizeForAudit(input.before),
      after: input.after === undefined ? Prisma.DbNull : sanitizeForAudit(input.after),
      ip: input.ip ?? input.req?.ip ?? null,
      userAgent: userAgent ? userAgent.slice(0, 512) : null,
    },
  });
}
