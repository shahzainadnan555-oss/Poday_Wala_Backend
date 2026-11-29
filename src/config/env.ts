/**
 * Environment configuration (ARCHITECTURE.md §2 rule 4, §5).
 *
 * - Loads `.env` (never overriding variables that are already set, so tests and the shell win).
 * - Validates every core variable with zod and applies safe development defaults.
 * - Refuses to boot in production when a simulator / console provider is enabled or when a secret is
 *   missing, left at its development default, or weak.
 *
 * Provider-specific variables (OpenAI, Google, SMS, email, JazzCash, Easypaisa, card gateway, Raast,
 * Expo push) are NOT parsed here: each owning module parses them in its own `config.ts` with zod
 * (use {@link readEnvSource} to get the cleaned raw values). They are listed in `.env.example`.
 */
import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config({ quiet: true });

/** Development-only defaults. Production refuses to boot if any secret still equals one of these. */
export const DEV_DEFAULTS = {
  DATABASE_URL: 'postgresql://podaywala:podaywala_dev@localhost:5432/podaywala_dev',
  JWT_ACCESS_SECRET: 'dev-insecure-jwt-access-secret-change-me-0123456789abcdef',
  OTP_PEPPER: 'dev-insecure-otp-pepper-change-me-0123456789abcdef',
  /** 32 zero-ish bytes would be obviously weak; this is a fixed, publicly known dev key. */
  FIELD_ENCRYPTION_KEY: 'ZGV2LWluc2VjdXJlLWZpZWxkLWtleS1jaGFuZ2UtbWU=',
  MEDIA_SIGNING_SECRET: 'dev-insecure-media-signing-secret-change-me-0123456789',
  SEED_ADMIN_PASSWORD: 'ChangeMe-Dev-12345',
} as const;

/** The well-known password of the local development database role. */
const DEV_DATABASE_PASSWORD = 'podaywala_dev';

/** pino log levels accepted by LOG_LEVEL. */
const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
/** A pino log level. */
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Remote IP trust for `X-Forwarded-For` (Fastify `trustProxy`): boolean, hop count, or IP/CIDR list. */
export type TrustProxySetting = boolean | number | string[];

function parseTrustProxy(value: string): TrustProxySetting {
  const v = value.trim().toLowerCase();
  if (v === '' || v === 'false' || v === '0' || v === 'no') return false;
  if (v === 'true' || v === 'yes') return true;
  if (/^\d+$/.test(v)) return Number(v);
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

const csv = (value: string): string[] =>
  value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const stripTrailingSlash = (url: string): string => url.replace(/\/+$/, '');

/** True when `value` is base64 (or base64url) that decodes to exactly 32 bytes. */
export function isBase64Key32(value: string): boolean {
  const normalized = value.trim();
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(normalized)) return false;
  return Buffer.from(normalized, normalized.includes('-') || normalized.includes('_') ? 'base64url' : 'base64').length === 32;
}

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  HOST: z.string().min(1).default('0.0.0.0'),
  /** Public base URL of this API (used for media URLs, payment return/callback URLs). */
  PUBLIC_API_URL: z.url().default('http://localhost:4000').transform(stripTrailingSlash),
  /** Mobile deep-link scheme, e.g. podaywala://pay/<id>. */
  APP_DEEP_LINK_SCHEME: z
    .string()
    .regex(/^[a-z][a-z0-9+.-]*$/, 'Must be a lowercase URL scheme')
    .default('podaywala'),
  /** Public URL of the web build of the app (Expo web). */
  APP_WEB_URL: z.url().default('http://localhost:8081').transform(stripTrailingSlash),
  /** Extra allowed browser origins (comma-separated). Expo web dev origins are added outside production. */
  CORS_ORIGINS: z.string().default('').transform(csv),
  TRUST_PROXY: z.string().default('false').transform(parseTrustProxy),

  DATABASE_URL: z.string().min(1).default(DEV_DEFAULTS.DATABASE_URL),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),

  JWT_ACCESS_SECRET: z.string().min(16).default(DEV_DEFAULTS.JWT_ACCESS_SECRET),
  OTP_PEPPER: z.string().min(16).default(DEV_DEFAULTS.OTP_PEPPER),
  /** 32-byte key (base64) for AES-256-GCM field encryption (IBAN, CNIC). */
  FIELD_ENCRYPTION_KEY: z
    .string()
    .default(DEV_DEFAULTS.FIELD_ENCRYPTION_KEY)
    .refine(isBase64Key32, 'Must be base64 that decodes to exactly 32 bytes (openssl rand -base64 32)'),
  MEDIA_SIGNING_SECRET: z.string().min(16).default(DEV_DEFAULTS.MEDIA_SIGNING_SECRET),

  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  LOCAL_UPLOAD_DIR: z.string().min(1).default('./storage/uploads'),
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().optional(),
  /** Custom endpoint for S3-compatible storage (Cloudflare R2, MinIO, Wasabi, ...). */
  S3_ENDPOINT: z.url().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_FORCE_PATH_STYLE: z.stringbool().default(false),
  /** Public (CDN/bucket) base URL for PUBLIC objects. When unset, public media is streamed by the API. */
  S3_PUBLIC_BASE_URL: z.url().optional().transform((v) => (v ? stripTrailingSlash(v) : v)),
  S3_KEY_PREFIX: z.string().optional(),

  LOG_LEVEL: z.enum(LOG_LEVELS).optional(),
  LOG_PRETTY: z.stringbool().optional(),
  /** Global rate limit per IP per minute (route-level overrides are stricter for auth/OTP). */
  RATE_LIMIT_GLOBAL_MAX: z.coerce.number().int().min(1).default(300),
  /** Run background jobs in this process (never in tests). Each job runs on one instance at a time. */
  JOBS_ENABLED: z.stringbool().default(true),

  /** `console` prints messages to the log (development only). Real adapters are chosen by the AUTH slice. */
  SMS_PROVIDER: z.string().trim().toLowerCase().default('console'),
  EMAIL_PROVIDER: z.string().trim().toLowerCase().default('console'),
  PAYMENT_SIMULATOR_ENABLED: z.stringbool().default(false),
  AI_SIMULATOR_ENABLED: z.stringbool().default(false),

  SEED_ADMIN_EMAIL: z.email().optional(),
  SEED_ADMIN_PASSWORD: z.string().optional(),
  SEED_ADMIN_PHONE: z.string().optional(),
  SEED_ADMIN_NAME: z.string().optional(),
});

type ParsedEnv = z.infer<typeof EnvSchema>;

/** Validated environment plus convenience flags. */
export type Env = Omit<ParsedEnv, 'LOG_LEVEL' | 'LOG_PRETTY'> & {
  LOG_LEVEL: LogLevel;
  LOG_PRETTY: boolean;
  isProduction: boolean;
  isDevelopment: boolean;
  isTest: boolean;
  /** SMS messages are printed to the log instead of being sent (never in production). */
  smsConsole: boolean;
  /** Emails are printed to the log instead of being sent (never in production). */
  emailConsole: boolean;
  /** Effective simulator switches (always false in production). */
  paymentSimulator: boolean;
  aiSimulator: boolean;
};

/** Thrown when the environment is invalid; `problems` lists every issue found. */
export class EnvError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Invalid environment configuration:\n  - ${problems.join('\n  - ')}`);
    this.name = 'EnvError';
    this.problems = problems;
  }
}

/**
 * Returns a copy of an env source with values trimmed and empty strings removed
 * (`FOO=` in .env means "not set"). Provider modules use this before parsing their own variables.
 */
export function readEnvSource(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(source)) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    if (value !== '') out[key] = value;
  }
  return out;
}

const WEAK_SECRET_PATTERN = /change[-_ ]?me|replace[-_ ]?me|placeholder|example|insecure|^(secret|password)$/i;

/** Heuristic strength check for shared secrets (length + character variety + no placeholder words). */
export function isWeakSecret(value: string | undefined): boolean {
  if (!value) return true;
  if (value.length < 32) return true;
  if (new Set(value).size < 12) return true;
  return WEAK_SECRET_PATTERN.test(value);
}

function databasePassword(url: string): string | null {
  try {
    return decodeURIComponent(new URL(url).password);
  } catch {
    return null;
  }
}

/** Production-only rules (ARCHITECTURE.md §2 rule 4). Returns human-readable problems. */
function productionProblems(env: ParsedEnv, source: Record<string, string>): string[] {
  const problems: string[] = [];

  if (env.PAYMENT_SIMULATOR_ENABLED) problems.push('PAYMENT_SIMULATOR_ENABLED must be false in production');
  if (env.AI_SIMULATOR_ENABLED) problems.push('AI_SIMULATOR_ENABLED must be false in production');
  if (env.SMS_PROVIDER === 'console') problems.push('SMS_PROVIDER must be a real SMS provider in production (not "console")');
  if (env.EMAIL_PROVIDER === 'console') problems.push('EMAIL_PROVIDER must be a real email provider in production (not "console")');

  const secrets = ['JWT_ACCESS_SECRET', 'OTP_PEPPER', 'MEDIA_SIGNING_SECRET'] as const;
  for (const name of secrets) {
    if (!source[name]) problems.push(`${name} is required in production`);
    else if (source[name] === DEV_DEFAULTS[name]) problems.push(`${name} must not use the development default`);
    else if (isWeakSecret(source[name])) problems.push(`${name} is too weak (use at least 32 random characters, e.g. openssl rand -base64 48)`);
  }
  if (new Set(secrets.map((name) => source[name]).filter(Boolean)).size !== secrets.filter((n) => source[n]).length) {
    problems.push('JWT_ACCESS_SECRET, OTP_PEPPER and MEDIA_SIGNING_SECRET must all be different');
  }

  if (!source.FIELD_ENCRYPTION_KEY) problems.push('FIELD_ENCRYPTION_KEY is required in production');
  else if (source.FIELD_ENCRYPTION_KEY === DEV_DEFAULTS.FIELD_ENCRYPTION_KEY) {
    problems.push('FIELD_ENCRYPTION_KEY must not use the development default');
  } else if (isBase64Key32(source.FIELD_ENCRYPTION_KEY)) {
    const key = Buffer.from(source.FIELD_ENCRYPTION_KEY, 'base64');
    if (new Set(key).size < 8) problems.push('FIELD_ENCRYPTION_KEY is too weak (generate it with openssl rand -base64 32)');
  }

  if (!source.DATABASE_URL) problems.push('DATABASE_URL is required in production');
  else {
    const password = databasePassword(source.DATABASE_URL);
    if (source.DATABASE_URL === DEV_DEFAULTS.DATABASE_URL || password === DEV_DATABASE_PASSWORD) {
      problems.push('DATABASE_URL must not use the development database credentials');
    } else if (!password) {
      problems.push('DATABASE_URL must include a database password in production');
    }
  }

  if (!env.PUBLIC_API_URL.startsWith('https://')) problems.push('PUBLIC_API_URL must use https:// in production');
  if (!env.APP_WEB_URL.startsWith('https://')) problems.push('APP_WEB_URL must use https:// in production');
  if (env.CORS_ORIGINS.includes('*')) problems.push('CORS_ORIGINS must list explicit origins in production (no "*")');

  if (env.SEED_ADMIN_PASSWORD !== undefined) {
    const p = env.SEED_ADMIN_PASSWORD;
    if (p === DEV_DEFAULTS.SEED_ADMIN_PASSWORD || p.length < 12 || !/[A-Za-z]/.test(p) || !/\d/.test(p) || WEAK_SECRET_PATTERN.test(p)) {
      problems.push('SEED_ADMIN_PASSWORD is weak or a development default (use 12+ characters with letters and numbers, or unset it)');
    }
  }

  return problems;
}

/**
 * Parses and validates an environment source. Pure (no side effects) so tests can call it with
 * crafted inputs. Throws {@link EnvError} listing every problem.
 */
export function parseEnv(input: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): Env {
  const source = readEnvSource(input as NodeJS.ProcessEnv);
  const result = EnvSchema.safeParse(source);
  if (!result.success) {
    throw new EnvError(result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`));
  }
  const parsed = result.data;
  const problems: string[] = [];

  if (parsed.STORAGE_DRIVER === 's3') {
    if (!parsed.S3_BUCKET) problems.push('S3_BUCKET is required when STORAGE_DRIVER=s3');
    if (!parsed.S3_REGION) problems.push('S3_REGION is required when STORAGE_DRIVER=s3 (use "auto" for Cloudflare R2)');
    if (Boolean(parsed.S3_ACCESS_KEY_ID) !== Boolean(parsed.S3_SECRET_ACCESS_KEY)) {
      problems.push('Set both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY (or neither, to use the default AWS credential chain)');
    }
  }

  const isProduction = parsed.NODE_ENV === 'production';
  if (isProduction) problems.push(...productionProblems(parsed, source));
  if (problems.length > 0) throw new EnvError(problems);

  const defaultLevel: LogLevel = parsed.NODE_ENV === 'test' ? 'silent' : 'info';
  return {
    ...parsed,
    LOG_LEVEL: parsed.LOG_LEVEL ?? defaultLevel,
    LOG_PRETTY: parsed.LOG_PRETTY ?? parsed.NODE_ENV === 'development',
    isProduction,
    isDevelopment: parsed.NODE_ENV === 'development',
    isTest: parsed.NODE_ENV === 'test',
    smsConsole: !isProduction && parsed.SMS_PROVIDER === 'console',
    emailConsole: !isProduction && parsed.EMAIL_PROVIDER === 'console',
    paymentSimulator: !isProduction && parsed.PAYMENT_SIMULATOR_ENABLED,
    aiSimulator: !isProduction && parsed.AI_SIMULATOR_ENABLED,
  };
}

/** The validated process environment. Importing this module validates `process.env` once. */
export const env: Env = parseEnv(process.env);
