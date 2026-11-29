import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { setSetting } from '../../src/lib/settings';
import { buildTestApp, createHouse, resetDb } from '../helpers';

type ConfigCity = { name: string; slug: string; status: string; isPilot: boolean; areas: Array<{ name: string; slug: string }> };

describe('GET /api/v1/meta/config', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildTestApp();
  });

  beforeEach(async () => {
    await resetDb();
  });

  afterAll(async () => {
    await app.close();
  });

  async function getConfig() {
    const res = await app.inject({ method: 'GET', url: '/api/v1/meta/config' });
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  it('describes a Pakistan-only, PKR-only app', async () => {
    const config = await getConfig();
    expect(config).toMatchObject({ country: 'PK', currency: 'PKR', timezone: 'Asia/Karachi' });
  });

  it('lists the pilot cities first (with areas), then every other open city of Pakistan', async () => {
    const { cities } = (await getConfig()) as { cities: ConfigCity[] };
    expect(cities.slice(0, 2).map((c) => c.slug)).toEqual(['islamabad', 'rawalpindi']);
    expect(cities.slice(0, 2).every((c) => c.status === 'ACTIVE' && c.isPilot)).toBe(true);
    const islamabad = cities[0];
    expect(islamabad?.areas.map((a) => a.name)).toEqual(expect.arrayContaining(['F-7', 'G-13', 'DHA Phase 2', 'Bani Gala']));
    expect(cities[1]?.areas.map((a) => a.name)).toEqual(expect.arrayContaining(['Saddar', 'Bahria Town Phase 8', 'Westridge']));
    // Owner decision 2026-11-25: every main city is open (all provinces, AJK and Gilgit-Baltistan).
    expect(cities.every((c) => c.status === 'ACTIVE')).toBe(true);
    expect(cities.map((c) => c.name)).toEqual(
      expect.arrayContaining(['Lahore', 'Karachi', 'Faisalabad', 'Multan', 'Peshawar', 'Quetta', 'Bahawalpur', 'Sukkur', 'Abbottabad', 'Gwadar', 'Gilgit', 'Muzaffarabad']),
    );
    expect(cities.find((c) => c.slug === 'lahore')?.areas.map((a) => a.name)).toEqual(expect.arrayContaining(['Gulberg', 'Johar Town', 'DHA Phase 5']));
    expect(cities).toHaveLength(96);
  });

  it('offers exactly the four digital payment methods (never cash)', async () => {
    const { paymentMethods } = await getConfig();
    expect(paymentMethods.map((m: { method: string }) => m.method)).toEqual(['JAZZCASH', 'EASYPAISA', 'RAAST', 'CARD']);
    for (const method of paymentMethods as Array<{ enabled: boolean; label: string; reason?: string }>) {
      expect(typeof method.enabled).toBe('boolean');
      expect(method.label).toBeTruthy();
      if (!method.enabled) expect(method.reason).toBeTruthy();
    }
    // No cash / cash-on-delivery option anywhere ("JazzCash" is a wallet brand, hence the word boundary).
    expect(JSON.stringify(paymentMethods)).not.toMatch(/\bcash\b|\bcod\b|delivery/i);
  });

  it('disables methods the owner switched off in settings', async () => {
    await setSetting('payments.enabledMethods', ['JAZZCASH'], null);
    const { paymentMethods } = await getConfig();
    const byMethod = Object.fromEntries((paymentMethods as Array<{ method: string; enabled: boolean; reason?: string }>).map((m) => [m.method, m]));
    expect(byMethod.EASYPAISA).toMatchObject({ enabled: false, reason: 'Not available right now' });
    expect(byMethod.CARD).toMatchObject({ enabled: false });
  });

  it('exposes feature switches, public Google client ids and support contacts from settings', async () => {
    await setSetting('support.email', 'help@podaywala.example', null);
    const config = await getConfig();
    expect(Object.keys(config.features).sort()).toEqual(['aiDesigner', 'aiSimulator', 'emailLive', 'googleSignIn', 'paymentSimulator', 'smsLive']);
    expect(Object.keys(config.googleClientIds).sort()).toEqual(['android', 'ios', 'web']);
    expect(config.support).toEqual({ phone: null, email: 'help@podaywala.example' });
  });

  it('single-vendor: exposes Poday Wala business contacts (from settings) and the internal house ids', async () => {
    const house = await createHouse();
    await setSetting('support.phone', '+923001112233', null);
    await setSetting('business.whatsapp', '+923004445566', null);
    await setSetting('business.address', 'Plot 1, F-7 Markaz, Islamabad', null);
    await setSetting('services.quoteTargetHours', 24, null);
    const config = await getConfig();
    expect(config.business).toEqual({
      name: 'Poday Wala',
      supportPhone: '+923001112233',
      supportEmail: null,
      whatsapp: '+923004445566',
      address: 'Plot 1, F-7 Markaz, Islamabad',
    });
    expect(config.house).toEqual({ storeId: house.storeId, teamProfileId: house.teamProfileId });
    expect(config.services).toEqual({ quoteTargetHours: 24 });
  });
});
