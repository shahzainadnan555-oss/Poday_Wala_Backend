import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../../src/lib/db';
import { AppError } from '../../src/lib/errors';
import { getSetting, invalidateSettingsCache, listSettings, SETTINGS_CACHE_TTL_MS, setSetting } from '../../src/lib/settings';
import { createUser, resetDb } from '../helpers';

describe('settings', () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns typed seeded values', async () => {
    expect(await getSetting('commission.defaultServiceBps')).toBe(1000);
    expect(await getSetting('payments.enabledMethods')).toEqual(['JAZZCASH', 'EASYPAISA', 'RAAST', 'CARD']);
    expect(await getSetting('sms.costPerMessagePkr')).toBeNull();
  });

  it('falls back to the built-in default (or the given fallback) when the row is missing', async () => {
    await prisma.appSetting.delete({ where: { key: 'otp.expirySeconds' } });
    invalidateSettingsCache();
    expect(await getSetting('otp.expirySeconds')).toBe(300);
    expect(await getSetting('otp.expirySeconds', 120)).toBe(120);
  });

  it('caches values for 30 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    expect(await getSetting('orders.paymentWindowMinutes')).toBe(30);
    await prisma.appSetting.update({ where: { key: 'orders.paymentWindowMinutes' }, data: { value: 45 } });
    expect(await getSetting('orders.paymentWindowMinutes')).toBe(30);
    vi.setSystemTime(Date.now() + SETTINGS_CACHE_TTL_MS - 1000);
    expect(await getSetting('orders.paymentWindowMinutes')).toBe(30);
    vi.setSystemTime(Date.now() + 2000);
    expect(await getSetting('orders.paymentWindowMinutes')).toBe(45);
  });

  it('setSetting validates, stores, audits and refreshes the cache immediately', async () => {
    const admin = await createUser({ roles: ['ADMIN'], adminPermissions: ['SETTINGS'] });
    expect(await getSetting('quotations.defaultValidityDays')).toBe(14);
    await setSetting('quotations.defaultValidityDays', 21, admin.id);
    expect(await getSetting('quotations.defaultValidityDays')).toBe(21);

    const row = await prisma.appSetting.findUniqueOrThrow({ where: { key: 'quotations.defaultValidityDays' } });
    expect(row.updatedByUserId).toBe(admin.id);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'settings.update', entityId: 'quotations.defaultValidityDays' } });
    expect(audit.actorUserId).toBe(admin.id);
    expect(audit.before).toEqual({ value: 14 });
    expect(audit.after).toEqual({ value: 21 });
  });

  it('rejects invalid values for known keys', async () => {
    await expect(setSetting('commission.defaultProductBps', 20_000, null)).rejects.toBeInstanceOf(AppError);
    await expect(setSetting('payments.enabledMethods', ['CASH'] as never, null)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(await getSetting('commission.defaultProductBps')).toBe(700);
  });

  it('ignores an invalid stored value and uses the default', async () => {
    await prisma.appSetting.update({ where: { key: 'otp.maxAttempts' }, data: { value: 'five' } });
    invalidateSettingsCache();
    expect(await getSetting('otp.maxAttempts')).toBe(5);
  });

  it('supports module-specific keys with a fallback of the same JSON kind', async () => {
    expect(await getSetting('mymodule.flag', false)).toBe(false);
    await setSetting('mymodule.flag', true, null);
    expect(await getSetting('mymodule.flag', false)).toBe(true);
    await prisma.appSetting.update({ where: { key: 'mymodule.flag' }, data: { value: 'yes' } });
    invalidateSettingsCache();
    expect(await getSetting('mymodule.flag', false)).toBe(false);
  });

  it('lists every known setting with its default for the admin screen', async () => {
    const items = await listSettings();
    const keys = items.map((item) => item.key);
    expect(keys).toEqual(expect.arrayContaining(['commission.defaultServiceBps', 'otp.maxPerIpPerHour', 'estimator.wastagePercent']));
    expect(items.find((item) => item.key === 'ai.usdToPkr')).toMatchObject({ value: 280, defaultValue: 280, known: true });
  });
});
