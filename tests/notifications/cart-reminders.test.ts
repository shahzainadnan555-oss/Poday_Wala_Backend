/**
 * Abandoned-cart reminders (src/modules/notifications/cart-reminders.ts): one reminder per cart state,
 * configurable delay, dedupe by contents, daily cap, max age, purchasable products only, preferences.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { listJobs } from '../../src/lib/jobs';
import { cartFingerprint, sendCartReminders } from '../../src/modules/notifications/cart-reminders';
import { parseCartReminderConfig } from '../../src/modules/notifications/config';
import { CART_REMINDERS_JOB } from '../../src/modules/notifications/jobs';
import { authHeaders, buildTestApp, createProduct, createSupplier, createUser, resetDb } from '../helpers';
import { addToCart } from '../orders/helpers';

const HOUR = 60 * 60_000;

describe('abandoned-cart reminders', () => {
  let app: FastifyInstance;
  let customer: User;
  const savedEnv = { delay: process.env.CART_REMINDER_DELAY_MINUTES, enabled: process.env.CART_REMINDERS_ENABLED };

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
    delete process.env.CART_REMINDER_DELAY_MINUTES;
    delete process.env.CART_REMINDERS_ENABLED;
    customer = await createUser({ phoneVerified: true });
  });
  afterEach(() => {
    if (savedEnv.delay === undefined) delete process.env.CART_REMINDER_DELAY_MINUTES;
    else process.env.CART_REMINDER_DELAY_MINUTES = savedEnv.delay;
    if (savedEnv.enabled === undefined) delete process.env.CART_REMINDERS_ENABLED;
    else process.env.CART_REMINDERS_ENABLED = savedEnv.enabled;
  });

  /** Moves the cart's last change back in time (Cart.updatedAt is bumped by every cart mutation). */
  async function ageCart(userId: string, at: Date) {
    await prisma.$executeRaw`UPDATE "Cart" SET "updatedAt" = ${at} WHERE "userId" = ${userId}::uuid`;
  }

  async function reminders(userId: string) {
    return prisma.notification.findMany({ where: { userId, type: 'CART_REMINDER' }, orderBy: { createdAt: 'asc' } });
  }

  async function cartWith(user: User, name = 'Interlocking pavers', quantity = 2) {
    const product = await createProduct({ name, price: 1200 });
    await addToCart(app, user, product.id, quantity);
    return product;
  }

  it('registers the job and parses the env configuration with safe defaults', () => {
    expect(listJobs().map((job) => job.name)).toContain(CART_REMINDERS_JOB);
    expect(parseCartReminderConfig({})).toEqual({ enabled: true, delayMinutes: 180 });
    expect(parseCartReminderConfig({ CART_REMINDER_DELAY_MINUTES: '45', CART_REMINDERS_ENABLED: 'false' })).toEqual({ enabled: false, delayMinutes: 45 });
    // Out of range / garbage → defaults (never a crash, never a 0-minute spam loop).
    expect(parseCartReminderConfig({ CART_REMINDER_DELAY_MINUTES: '1' })).toEqual({ enabled: true, delayMinutes: 180 });
    expect(parseCartReminderConfig({ CART_REMINDER_DELAY_MINUTES: 'soon' })).toEqual({ enabled: true, delayMinutes: 180 });
  });

  it('sends exactly one reminder after the delay, with a deep link to the cart', async () => {
    const now = new Date();
    await cartWith(customer, 'Interlocking pavers');
    await cartWith(customer, 'Ficus plant');
    await ageCart(customer.id, new Date(now.getTime() - 2 * HOUR));

    // Default delay is 3 hours: not yet.
    expect(await sendCartReminders(now)).toMatchObject({ sent: 0 });
    expect(await reminders(customer.id)).toHaveLength(0);

    await ageCart(customer.id, new Date(now.getTime() - 4 * HOUR));
    expect(await sendCartReminders(now)).toMatchObject({ checked: 1, sent: 1 });
    const [notice] = await reminders(customer.id);
    expect(notice).toMatchObject({ category: 'PROMOTIONS', title: 'Still thinking it over?' });
    expect(notice?.body).toMatch(/and 1 other item are waiting in your cart/);
    expect(notice?.data).toMatchObject({ route: '/cart', itemCount: 2 });

    // Next runs (even hours later) never repeat it while the cart is unchanged.
    expect(await sendCartReminders(now)).toMatchObject({ checked: 0, sent: 0 });
    expect(await sendCartReminders(new Date(now.getTime() + 30 * HOUR))).toMatchObject({ sent: 0 });
    expect(await reminders(customer.id)).toHaveLength(1);

    // The deep link opens in the inbox DTO too.
    const inbox = await app.inject({ method: 'GET', url: '/api/v1/notifications', headers: await authHeaders(customer) });
    expect(inbox.json().items[0]).toMatchObject({ type: 'CART_REMINDER', route: '/cart', read: false });
  });

  it('honours CART_REMINDER_DELAY_MINUTES and CART_REMINDERS_ENABLED', async () => {
    const now = new Date();
    await cartWith(customer);
    await ageCart(customer.id, new Date(now.getTime() - 40 * 60_000));
    process.env.CART_REMINDERS_ENABLED = 'false';
    process.env.CART_REMINDER_DELAY_MINUTES = '30';
    expect(await sendCartReminders(now)).toEqual({ checked: 0, sent: 0, skipped: 0 });
    process.env.CART_REMINDERS_ENABLED = 'true';
    expect(await sendCartReminders(now)).toMatchObject({ sent: 1 });
    const [notice] = await reminders(customer.id);
    expect(notice?.body).toMatch(/^Interlocking pavers is waiting in your cart/);
  });

  it('reminds again only after the cart changed, never twice for the same contents, at most once a day', async () => {
    const t0 = new Date();
    const pavers = await cartWith(customer);
    await ageCart(customer.id, new Date(t0.getTime() - 4 * HOUR));
    expect(await sendCartReminders(t0)).toMatchObject({ sent: 1 });

    // The cart changes 1 h later and is left alone again: within 24 h of the last reminder → nothing.
    await cartWith(customer, 'Garden lights', 1);
    const changedAt = new Date(t0.getTime() + HOUR);
    await ageCart(customer.id, changedAt);
    expect(await sendCartReminders(new Date(t0.getTime() + 5 * HOUR))).toMatchObject({ sent: 0 });

    // A day later the changed cart gets its single reminder.
    expect(await sendCartReminders(new Date(t0.getTime() + 25 * HOUR))).toMatchObject({ sent: 1 });
    expect(await reminders(customer.id)).toHaveLength(2);

    // Remove and re-add the same line → identical contents → skipped (no spam), even days later.
    const cart = await prisma.cart.findUniqueOrThrow({ where: { userId: customer.id }, include: { items: true } });
    const line = cart.items.find((item) => item.productId === pavers.id);
    const headers = await authHeaders(customer);
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/cart/items/${line?.id}`, headers })).statusCode).toBe(200);
    await addToCart(app, customer, pavers.id, 2);
    await ageCart(customer.id, new Date(t0.getTime() + 30 * HOUR));
    expect(await sendCartReminders(new Date(t0.getTime() + 60 * HOUR))).toMatchObject({ checked: 1, sent: 0, skipped: 1 });
    expect(await reminders(customer.id)).toHaveLength(2);
  });

  it('ignores empty carts, carts idle for over 7 days, unavailable products and inactive accounts', async () => {
    const now = new Date();
    // Empty cart row.
    await prisma.cart.create({ data: { userId: customer.id } });
    await ageCart(customer.id, new Date(now.getTime() - 5 * HOUR));

    // Old cart.
    const old = await createUser();
    await cartWith(old);
    await ageCart(old.id, new Date(now.getTime() - 8 * 24 * HOUR));

    // Only unpurchasable products (withdrawn after being added).
    const withdrawn = await createUser();
    const product = await cartWith(withdrawn);
    await prisma.product.update({ where: { id: product.id }, data: { status: 'INACTIVE' } });
    await ageCart(withdrawn.id, new Date(now.getTime() - 5 * HOUR));

    // Suspended account.
    const suspended = await createUser();
    await cartWith(suspended);
    await prisma.user.update({ where: { id: suspended.id }, data: { status: 'SUSPENDED' } });
    await ageCart(suspended.id, new Date(now.getTime() - 5 * HOUR));

    const summary = await sendCartReminders(now);
    expect(summary.sent).toBe(0);
    expect(await prisma.notification.count({ where: { type: 'CART_REMINDER' } })).toBe(0);
    // The unavailable cart was looked at once and is not re-scanned every run.
    expect(summary).toMatchObject({ checked: 1, skipped: 1 });
    expect(await sendCartReminders(now)).toMatchObject({ checked: 0 });
  });

  it('respects notification preferences (Offers & news turned off → no in-app notice, no repeat)', async () => {
    const now = new Date();
    await prisma.notificationPreference.create({ data: { userId: customer.id, category: 'PROMOTIONS', push: false, email: false, sms: false, inApp: false } });
    await cartWith(customer);
    await ageCart(customer.id, new Date(now.getTime() - 4 * HOUR));
    expect(await sendCartReminders(now)).toMatchObject({ sent: 1 });
    expect(await reminders(customer.id)).toHaveLength(0);
    const state = await prisma.cartReminder.findFirstOrThrow();
    expect(state.notificationId).toBeNull();
    expect(await sendCartReminders(new Date(now.getTime() + 48 * HOUR))).toMatchObject({ sent: 0 });
  });

  it('treats a checkout as cart activity (leftover lines wait a full delay again)', async () => {
    const now = new Date();
    const supplier = await createSupplier();
    const product = await createProduct({ supplierId: supplier.supplier.id });
    await addToCart(app, customer, product.id, 1);
    await ageCart(customer.id, new Date(now.getTime() - 10 * HOUR));
    // A checkout an hour ago (OrderGroup.createdAt) counts as activity.
    const address = await prisma.address.create({
      data: { userId: customer.id, contactName: 'A', contactPhone: '+923001234567', line1: 'House 1', cityId: (await prisma.city.findFirstOrThrow({ where: { slug: 'islamabad' } })).id },
    });
    await prisma.orderGroup.create({
      data: {
        ref: `PW-CHK-${Date.now().toString(36).toUpperCase().slice(-6)}`,
        customerId: customer.id,
        addressId: address.id,
        addressSnapshot: {},
        cityId: address.cityId,
        subtotal: 1000,
        deliveryTotal: 0,
        discountTotal: 0,
        total: 1000,
        createdAt: new Date(now.getTime() - HOUR),
      },
    });
    expect(await sendCartReminders(now)).toMatchObject({ sent: 0 });
    expect(await sendCartReminders(new Date(now.getTime() + 3 * HOUR))).toMatchObject({ sent: 1 });
  });

  it('fingerprints carts independently of line order', () => {
    const a = { productId: 'a', quantity: 1 };
    const b = { productId: 'b', quantity: 2.5 };
    expect(cartFingerprint([a, b])).toBe(cartFingerprint([b, a]));
    expect(cartFingerprint([a, b])).not.toBe(cartFingerprint([a, { ...b, quantity: 3 }]));
  });
});
