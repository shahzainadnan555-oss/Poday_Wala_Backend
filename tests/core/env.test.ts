import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { DEV_DEFAULTS, EnvError, parseEnv } from '../../src/config/env';

const secret = () => randomBytes(48).toString('base64url');

/** A complete, valid production configuration (example domains are reserved .example names). */
function productionEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://app_user:Vx9-long-Random-Db-Password@db.internal:5432/podaywala',
    JWT_ACCESS_SECRET: secret(),
    OTP_PEPPER: secret(),
    MEDIA_SIGNING_SECRET: secret(),
    FIELD_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    PUBLIC_API_URL: 'https://api.podaywala.example',
    APP_WEB_URL: 'https://app.podaywala.example',
    CORS_ORIGINS: 'https://admin.podaywala.example',
    SMS_PROVIDER: 'real-sms-provider',
    EMAIL_PROVIDER: 'smtp',
    PAYMENT_SIMULATOR_ENABLED: 'false',
    AI_SIMULATOR_ENABLED: 'false',
    ...overrides,
  };
}

function problemsOf(input: Record<string, string | undefined>): string[] {
  try {
    parseEnv(input);
  } catch (error) {
    if (error instanceof EnvError) return error.problems;
    throw error;
  }
  return [];
}

describe('environment validation', () => {
  it('accepts a complete production configuration with simulators off', () => {
    const env = parseEnv(productionEnv());
    expect(env.isProduction).toBe(true);
    expect(env.paymentSimulator).toBe(false);
    expect(env.aiSimulator).toBe(false);
    expect(env.smsConsole).toBe(false);
    expect(env.PUBLIC_API_URL).toBe('https://api.podaywala.example');
  });

  it('refuses to boot in production with the payment simulator enabled', () => {
    expect(problemsOf(productionEnv({ PAYMENT_SIMULATOR_ENABLED: 'true' }))).toEqual(
      expect.arrayContaining([expect.stringContaining('PAYMENT_SIMULATOR_ENABLED')]),
    );
  });

  it('refuses to boot in production with the AI simulator enabled', () => {
    expect(problemsOf(productionEnv({ AI_SIMULATOR_ENABLED: 'true' }))).toEqual(
      expect.arrayContaining([expect.stringContaining('AI_SIMULATOR_ENABLED')]),
    );
  });

  it('refuses console SMS / email providers in production (including the default)', () => {
    expect(problemsOf(productionEnv({ SMS_PROVIDER: 'console' }))).toEqual(expect.arrayContaining([expect.stringContaining('SMS_PROVIDER')]));
    expect(problemsOf(productionEnv({ EMAIL_PROVIDER: undefined }))).toEqual(expect.arrayContaining([expect.stringContaining('EMAIL_PROVIDER')]));
  });

  it('refuses missing, development-default and weak secrets in production', () => {
    expect(problemsOf(productionEnv({ JWT_ACCESS_SECRET: undefined }))).toEqual(expect.arrayContaining(['JWT_ACCESS_SECRET is required in production']));
    expect(problemsOf(productionEnv({ OTP_PEPPER: DEV_DEFAULTS.OTP_PEPPER }))).toEqual(
      expect.arrayContaining(['OTP_PEPPER must not use the development default']),
    );
    expect(problemsOf(productionEnv({ MEDIA_SIGNING_SECRET: 'a'.repeat(40) }))).toEqual(
      expect.arrayContaining([expect.stringContaining('MEDIA_SIGNING_SECRET is too weak')]),
    );
    expect(problemsOf(productionEnv({ FIELD_ENCRYPTION_KEY: DEV_DEFAULTS.FIELD_ENCRYPTION_KEY }))).toEqual(
      expect.arrayContaining(['FIELD_ENCRYPTION_KEY must not use the development default']),
    );
  });

  it('refuses the development database credentials and plain-http URLs in production', () => {
    expect(problemsOf(productionEnv({ DATABASE_URL: DEV_DEFAULTS.DATABASE_URL }))).toEqual(
      expect.arrayContaining(['DATABASE_URL must not use the development database credentials']),
    );
    expect(problemsOf(productionEnv({ PUBLIC_API_URL: 'http://api.podaywala.example' }))).toEqual(
      expect.arrayContaining(['PUBLIC_API_URL must use https:// in production']),
    );
  });

  it('refuses a weak or default seed admin password in production', () => {
    expect(problemsOf(productionEnv({ SEED_ADMIN_PASSWORD: DEV_DEFAULTS.SEED_ADMIN_PASSWORD }))).toEqual(
      expect.arrayContaining([expect.stringContaining('SEED_ADMIN_PASSWORD')]),
    );
  });

  it('reports every problem at once', () => {
    const problems = problemsOf({ NODE_ENV: 'production', PAYMENT_SIMULATOR_ENABLED: 'true', AI_SIMULATOR_ENABLED: 'true' });
    expect(problems.length).toBeGreaterThanOrEqual(8);
  });

  it('allows simulators and development defaults outside production', () => {
    const env = parseEnv({ NODE_ENV: 'development', PAYMENT_SIMULATOR_ENABLED: 'true', AI_SIMULATOR_ENABLED: 'true' });
    expect(env.paymentSimulator).toBe(true);
    expect(env.aiSimulator).toBe(true);
    expect(env.smsConsole).toBe(true);
    expect(env.JWT_ACCESS_SECRET).toBe(DEV_DEFAULTS.JWT_ACCESS_SECRET);
    expect(env.PORT).toBe(4000);
  });

  it('validates the field encryption key in every environment', () => {
    expect(problemsOf({ NODE_ENV: 'development', FIELD_ENCRYPTION_KEY: Buffer.alloc(16, 7).toString('base64') })).toEqual(
      expect.arrayContaining([expect.stringContaining('FIELD_ENCRYPTION_KEY')]),
    );
  });

  it('treats empty values as unset', () => {
    const env = parseEnv({ NODE_ENV: 'development', S3_BUCKET: '', CORS_ORIGINS: '' });
    expect(env.S3_BUCKET).toBeUndefined();
    expect(env.CORS_ORIGINS).toEqual([]);
  });
});
