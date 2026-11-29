/**
 * Admin settings (§17): visibility (HIDDEN / SUPER_ADMIN keys), validation through setSetting, audit.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { getSetting } from '../../src/lib/settings';
import { buildTestApp, createHouse, createUser, prisma, resetDb } from '../helpers';
import { Api, createStaff, createSuperAdmin } from './helpers';

type Setting = { key: string; value: unknown; defaultValue: unknown; description: string | null; isDefault: boolean; updatedAt: string | null; updatedByUserId: string | null; group: string };

describe('admin settings', () => {
  let app: FastifyInstance;
  let api: Api;

  beforeAll(async () => {
    app = await buildTestApp();
    api = new Api(app);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
    await createHouse();
  });

  it('guards: 401 without a session, 403 without SETTINGS and for FIELD_TEAM-only staff', async () => {
    expect((await api.call(null, 'GET', '/api/v1/admin/settings')).statusCode).toBe(401);
    expect((await api.call(null, 'PUT', '/api/v1/admin/settings/support.phone', { value: '+923001234567' })).statusCode).toBe(401);
    const ops = await createStaff(['PROJECTS', 'ORDERS']);
    const crew = await createStaff(['FIELD_TEAM']);
    const customer = await createUser({ phoneVerified: true });
    for (const user of [ops, crew, customer]) {
      expect((await api.call(user, 'GET', '/api/v1/admin/settings')).statusCode).toBe(403);
      expect((await api.call(user, 'PUT', '/api/v1/admin/settings/support.phone', { value: 'x' })).statusCode).toBe(403);
    }
  });

  it('lists only visible keys (otp.* / sms.* for super admins), never commission.* or projects.maxInvites', async () => {
    const settingsStaff = await createStaff(['SETTINGS']);
    const list = await api.ok<Setting[]>(settingsStaff, 'GET', '/api/v1/admin/settings');
    const keys = list.map((s) => s.key);
    expect(keys).toEqual(expect.arrayContaining(['support.phone', 'business.legalName', 'store.lowStockThreshold', 'orders.autoCompleteDays', 'ai.usdToPkr', 'estimator.wastagePercent', 'payments.enabledMethods']));
    expect(keys.some((k) => k.startsWith('commission.') || k === 'projects.maxInvites' || k.startsWith('otp.') || k.startsWith('sms.'))).toBe(false);
    const low = list.find((s) => s.key === 'store.lowStockThreshold');
    expect(low).toMatchObject({ value: 5, defaultValue: 5, group: 'store' });
    expect(typeof low?.description).toBe('string');

    const superAdmin = await createSuperAdmin();
    const superKeys = (await api.ok<Setting[]>(superAdmin, 'GET', '/api/v1/admin/settings')).map((s) => s.key);
    expect(superKeys).toEqual(expect.arrayContaining(['otp.maxAttempts', 'sms.costPerMessagePkr']));
    expect(superKeys.some((k) => k.startsWith('commission.') || k === 'projects.maxInvites')).toBe(false);
  });

  it('updates a visible key (validated + audited)', async () => {
    const staff = await createStaff(['SETTINGS']);
    const updated = await api.ok<Setting>(staff, 'PUT', '/api/v1/admin/settings/store.lowStockThreshold', { value: 12 });
    expect(updated).toMatchObject({ key: 'store.lowStockThreshold', value: 12, isDefault: false, updatedByUserId: staff.id, group: 'store' });
    expect(await getSetting('store.lowStockThreshold')).toBe(12);
    const row = await prisma.auditLog.findFirstOrThrow({ where: { entityType: 'AppSetting', entityId: 'store.lowStockThreshold' } });
    expect(row).toMatchObject({ actorUserId: staff.id, action: 'settings.update', after: { value: 12 } });

    const email = await api.ok<Setting>(staff, 'PUT', '/api/v1/admin/settings/support.email', { value: 'help@podaywala.pk' });
    expect(email.value).toBe('help@podaywala.pk');
  });

  it('400 on invalid values and missing value', async () => {
    const staff = await createStaff(['SETTINGS']);
    const tooBig = await api.call(staff, 'PUT', '/api/v1/admin/settings/store.lowStockThreshold', { value: -1 });
    expect(tooBig.statusCode).toBe(400);
    expect(tooBig.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR', details: { fields: { value: expect.any(String) } } } });
    expect((await api.call(staff, 'PUT', '/api/v1/admin/settings/support.email', { value: 'not-an-email' })).statusCode).toBe(400);
    expect((await api.call(staff, 'PUT', '/api/v1/admin/settings/orders.autoCompleteDays', { value: 'three' })).statusCode).toBe(400);
    expect((await api.call(staff, 'PUT', '/api/v1/admin/settings/orders.autoCompleteDays', {})).statusCode).toBe(400);
    expect(await prisma.auditLog.count({ where: { entityType: 'AppSetting' } })).toBe(0);
  });

  it('hidden / unknown keys → 404; SUPER_ADMIN keys need a super admin', async () => {
    const staff = await createStaff(['SETTINGS']);
    for (const key of ['commission.defaultServiceBps', 'projects.maxInvites', 'made.up']) {
      expect((await api.call(staff, 'PUT', `/api/v1/admin/settings/${key}`, { value: 5 })).statusCode).toBe(404);
    }
    const denied = await api.call(staff, 'PUT', '/api/v1/admin/settings/otp.maxAttempts', { value: 4 });
    expect(denied.statusCode).toBe(403);
    const superAdmin = await createSuperAdmin();
    const ok = await api.ok<Setting>(superAdmin, 'PUT', '/api/v1/admin/settings/otp.maxAttempts', { value: 4 });
    expect(ok.value).toBe(4);
    expect((await api.call(superAdmin, 'PUT', '/api/v1/admin/settings/commission.defaultProductBps', { value: 1 })).statusCode).toBe(404);
  });
});
