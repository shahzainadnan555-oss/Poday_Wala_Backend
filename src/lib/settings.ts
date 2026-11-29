/**
 * Owner-editable settings stored in `AppSetting` (ARCHITECTURE.md §4 "AppSetting").
 *
 *   const bps = await getSetting('commission.defaultServiceBps');        // typed, default 1000
 *   const maxInvites = await getSetting('projects.maxInvites');           // typed, default 10
 *   const custom = await getSetting('mymodule.someFlag', false);          // any other key needs a fallback
 *   await setSetting('orders.paymentWindowMinutes', 45, adminUserId);     // validated + audited
 *
 * Values are cached in-process for 30 seconds (other API instances see changes within 30 s).
 * Known keys are validated with zod; an invalid stored value is ignored (logged) and the default used.
 * Missing rows fall back to the default, so the app works before the seed runs.
 */
import { z } from 'zod';

import { audit } from './audit';
import { prisma, PaymentMethod, Prisma } from './db';
import { badRequest } from './errors';
import { logger } from './logger';

/** Definition of a known setting. */
export interface SettingDefinition<T> {
  schema: z.ZodType<T>;
  default: T;
  description: string;
}

const define = <T>(schema: z.ZodType<T>, value: T, description: string): SettingDefinition<T> => ({
  schema,
  default: value,
  description,
});

const int = (min: number, max: number) => z.number().int().min(min).max(max);

/**
 * Every known setting, its validation and default. The seed creates missing rows from this list.
 * Modules may use additional keys via `getSetting(key, fallback)`.
 */
export const SETTING_DEFINITIONS = {
  'commission.defaultServiceBps': define(int(0, 10_000), 1000, 'Default commission on services, in basis points (1000 = 10%). Used when no commission rule matches.'),
  'commission.defaultProductBps': define(int(0, 10_000), 700, 'Default commission on product sales, in basis points (700 = 7%). Used when no commission rule matches.'),
  'otp.expirySeconds': define(int(60, 1800), 300, 'How long an SMS verification code stays valid (seconds).'),
  'otp.resendCooldownSeconds': define(int(15, 600), 60, 'Minimum wait before a new SMS code can be requested (seconds).'),
  'otp.maxAttempts': define(int(1, 10), 5, 'Wrong-code attempts allowed per SMS code before it is blocked.'),
  'otp.maxPerPhonePerHour': define(int(1, 50), 5, 'Maximum SMS codes sent to one phone number per hour.'),
  'otp.maxPerIpPerHour': define(int(1, 500), 20, 'Maximum SMS codes requested from one IP address per hour.'),
  'ai.usdToPkr': define(z.number().positive().max(10_000), 280, 'Exchange rate used to convert AI API costs from USD to PKR for reporting.'),
  'ai.dailyGenerationLimitPerUser': define(int(0, 1000), 20, 'Maximum AI design generations per user per day.'),
  'ai.globalDailyBudgetUsd': define(z.number().min(0).max(100_000), 50, 'Maximum total OpenAI spend per day (USD) before AI generation pauses.'),
  'payments.expiryMinutes': define(int(5, 1440), 30, 'Minutes before an unpaid payment attempt expires.'),
  'payments.enabledMethods': define(
    z.array(z.enum(PaymentMethod)).max(4),
    [PaymentMethod.JAZZCASH, PaymentMethod.EASYPAISA, PaymentMethod.RAAST, PaymentMethod.CARD],
    'Digital payment methods offered to customers (a method also needs its provider to be configured). Cash is never offered.',
  ),
  'quotations.defaultValidityDays': define(int(1, 90), 14, 'Default number of days a quotation stays valid.'),
  'orders.paymentWindowMinutes': define(int(5, 1440), 30, 'Minutes a customer has to pay for an order before it expires and stock is released.'),
  'projects.maxInvites': define(int(1, 50), 10, 'Maximum professionals invited to quote on a project request.'),
  'support.phone': define(z.string().max(40), '', 'Customer support phone number shown in the app (empty = not shown).'),
  'support.email': define(z.union([z.literal(''), z.email()]), '', 'Customer support email address shown in the app (empty = not shown).'),
  'sms.costPerMessagePkr': define(z.number().min(0).max(1000).nullable(), null, "Price per SMS from your SMS provider in PKR, used for cost reports (empty = unknown; set it from your provider's rate)."),
  'estimator.wastagePercent': define(z.number().min(0).max(50), 5, 'Wastage allowance added to material quantities in cost estimates (percent).'),
  // --- SINGLE-VENDOR (Phase 0, docs/SINGLE_VENDOR_PLAN.md §3.6) ---
  'business.legalName': define(z.string().max(200), 'Poday Wala', 'Registered business name printed on invoices.'),
  'business.ntn': define(z.string().max(40), '', 'National Tax Number (NTN) printed on invoices (empty = not shown).'),
  'business.address': define(z.string().max(500), '', 'Business address shown in the app and on invoices (empty = not shown).'),
  'business.whatsapp': define(z.string().max(40), '+92 371 3391988', 'WhatsApp number for customer help and enquiries, in +92 format (empty = not shown). Owner decision 2026-11-25: the one public contact number.'),
  'services.quoteTargetHours': define(int(1, 720), 48, 'Target time for the team to send a quotation after a service request (hours). Shown to customers.'),
  'orders.defaultDeliveryFee': define(int(0, 100_000), 200, 'Delivery fee (PKR) used when a new city is added to the delivery fee table.'),
  'orders.autoCompleteDays': define(int(1, 30), 3, 'Days after delivery before an order completes automatically.'),
  'store.lowStockThreshold': define(int(0, 100_000), 5, 'Stock level at or below which a product is flagged as low stock on the dashboard.'),
} as const satisfies Record<string, SettingDefinition<unknown>>;

/**
 * SINGLE-VENDOR: who may see / edit a known setting in the admin settings screen (GET/PUT /admin/settings).
 *  - VISIBLE     : SETTINGS permission (or SUPER_ADMIN)
 *  - SUPER_ADMIN : SUPER_ADMIN only (OTP / SMS security knobs)
 *  - HIDDEN      : never listed or editable (marketplace leftovers; rows exist but no code reads them)
 */
export type SettingVisibility = 'VISIBLE' | 'SUPER_ADMIN' | 'HIDDEN';

const HIDDEN_SETTING_KEYS: ReadonlySet<string> = new Set(['commission.defaultServiceBps', 'commission.defaultProductBps', 'projects.maxInvites']);

/** Visibility of a setting key in the admin app (unknown keys are HIDDEN). */
export function settingVisibility(key: string): SettingVisibility {
  if (!isKnownKey(key) || HIDDEN_SETTING_KEYS.has(key)) return 'HIDDEN';
  if (key.startsWith('otp.') || key.startsWith('sms.')) return 'SUPER_ADMIN';
  return 'VISIBLE';
}

/** A setting key with a known type and default. */
export type KnownSettingKey = keyof typeof SETTING_DEFINITIONS;
/** The value type of a known setting. */
export type SettingValue<K extends KnownSettingKey> = (typeof SETTING_DEFINITIONS)[K] extends SettingDefinition<infer T> ? T : never;

/** Cache time-to-live (ms). */
export const SETTINGS_CACHE_TTL_MS = 30_000;

const MISSING = Symbol('missing');
type CacheEntry = { raw: Prisma.JsonValue | typeof MISSING; expiresAt: number };
const cache = new Map<string, CacheEntry>();

function isKnownKey(key: string): key is KnownSettingKey {
  return Object.hasOwn(SETTING_DEFINITIONS, key);
}

function sameJsonKind(value: unknown, fallback: unknown): boolean {
  if (fallback === null || fallback === undefined) return true;
  if (Array.isArray(fallback)) return Array.isArray(value);
  if (typeof fallback === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value);
  return typeof value === typeof fallback;
}

async function loadRaw(key: string): Promise<Prisma.JsonValue | typeof MISSING> {
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) return cached.raw;
  try {
    const row = await prisma.appSetting.findUnique({ where: { key }, select: { value: true } });
    const raw = row ? row.value : MISSING;
    cache.set(key, { raw, expiresAt: now + SETTINGS_CACHE_TTL_MS });
    return raw;
  } catch (error) {
    logger.error({ err: error, key }, 'Could not read setting; using its default');
    return MISSING;
  }
}

/**
 * Reads a setting (cached 30 s). Known keys are typed and validated; `fallback` overrides the built-in
 * default. Unknown keys require a fallback, whose JSON kind (number/string/boolean/array/object) the
 * stored value must match.
 */
export async function getSetting<K extends KnownSettingKey>(key: K, fallback?: SettingValue<K>): Promise<SettingValue<K>>;
export async function getSetting<T>(key: string, fallback: T): Promise<T>;
export async function getSetting(key: string, fallback?: unknown): Promise<unknown> {
  const raw = await loadRaw(key);
  if (isKnownKey(key)) {
    const definition = SETTING_DEFINITIONS[key] as SettingDefinition<unknown>;
    const defaultValue = fallback !== undefined ? fallback : definition.default;
    if (raw === MISSING) return defaultValue;
    const parsed = definition.schema.safeParse(raw);
    if (parsed.success) return parsed.data;
    logger.warn({ key, issues: parsed.error.issues }, 'Stored setting is invalid; using its default');
    return defaultValue;
  }
  if (raw === MISSING || raw === null) return fallback;
  if (!sameJsonKind(raw, fallback)) {
    logger.warn({ key }, 'Stored setting has an unexpected type; using the fallback');
    return fallback;
  }
  return raw;
}

/**
 * Validates and stores a setting, writes an AuditLog entry and clears the local cache entry.
 * Throws 400 VALIDATION_ERROR when a known key gets an invalid value.
 */
export async function setSetting<K extends KnownSettingKey>(key: K, value: SettingValue<K>, actorUserId: string | null, options?: SetSettingOptions): Promise<SettingValue<K>>;
export async function setSetting<T extends Prisma.InputJsonValue>(key: string, value: T, actorUserId: string | null, options?: SetSettingOptions): Promise<T>;
export async function setSetting(key: string, value: unknown, actorUserId: string | null, options: SetSettingOptions = {}): Promise<unknown> {
  let stored = value;
  let description = options.description;
  if (isKnownKey(key)) {
    const definition = SETTING_DEFINITIONS[key] as SettingDefinition<unknown>;
    const parsed = definition.schema.safeParse(value);
    if (!parsed.success) {
      throw badRequest(`Invalid value for ${key}: ${parsed.error.issues[0]?.message ?? 'invalid value'}`, {
        fields: { value: parsed.error.issues[0]?.message ?? 'Invalid value' },
      });
    }
    stored = parsed.data;
    description ??= definition.description;
  }
  if (stored === undefined) throw badRequest('A setting value is required.');
  const jsonValue = (stored === null ? Prisma.JsonNull : stored) as Prisma.InputJsonValue | typeof Prisma.JsonNull;

  await prisma.$transaction(async (tx) => {
    const before = await tx.appSetting.findUnique({ where: { key } });
    const row = await tx.appSetting.upsert({
      where: { key },
      create: { key, value: jsonValue, description: description ?? null, updatedByUserId: actorUserId },
      update: { value: jsonValue, updatedByUserId: actorUserId, ...(description ? { description } : {}) },
    });
    await audit(
      {
        actorUserId,
        action: 'settings.update',
        entityType: 'AppSetting',
        entityId: key,
        before: before ? { value: before.value } : null,
        after: { value: row.value },
        req: options.req,
      },
      tx,
    );
  });
  invalidateSettingsCache(key);
  return stored;
}

/** Options for {@link setSetting}. */
export interface SetSettingOptions {
  description?: string;
  /** The admin request, for the audit log's IP and user agent. */
  req?: Parameters<typeof audit>[0]['req'];
}

/** Clears one cached setting, or all of them. */
export function invalidateSettingsCache(key?: string): void {
  if (key) cache.delete(key);
  else cache.clear();
}

/** A setting as listed for administration. */
export interface SettingListItem {
  key: string;
  value: unknown;
  defaultValue: unknown;
  description: string | null;
  isDefault: boolean;
  known: boolean;
  updatedAt: Date | null;
  updatedByUserId: string | null;
}

/** Lists every known setting (with defaults) plus any extra stored keys - for the admin settings screen. */
export async function listSettings(): Promise<SettingListItem[]> {
  const rows = await prisma.appSetting.findMany({ orderBy: { key: 'asc' } });
  const byKey = new Map(rows.map((row) => [row.key, row]));
  const items: SettingListItem[] = [];
  for (const [key, definition] of Object.entries(SETTING_DEFINITIONS) as [KnownSettingKey, SettingDefinition<unknown>][]) {
    const row = byKey.get(key);
    const parsed = row ? definition.schema.safeParse(row.value) : null;
    items.push({
      key,
      value: parsed?.success ? parsed.data : definition.default,
      defaultValue: definition.default,
      description: row?.description ?? definition.description,
      isDefault: !row,
      known: true,
      updatedAt: row?.updatedAt ?? null,
      updatedByUserId: row?.updatedByUserId ?? null,
    });
    byKey.delete(key);
  }
  for (const row of byKey.values()) {
    items.push({
      key: row.key,
      value: row.value,
      defaultValue: null,
      description: row.description,
      isDefault: false,
      known: false,
      updatedAt: row.updatedAt,
      updatedByUserId: row.updatedByUserId,
    });
  }
  return items;
}
