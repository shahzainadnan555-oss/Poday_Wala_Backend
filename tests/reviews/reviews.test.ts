/**
 * /api/v1/reviews (single-vendor): reviews are of a Poday Wala PRODUCT (from a delivered order) or of Poday
 * Wala's SERVICE (from a completed booking; internally targetType PROFESSIONAL + the house team). Eligibility,
 * creation rules, duplicates (incl. concurrent submissions), rating aggregates, staff response as "Poday Wala"
 * and reports.
 */
import type { FastifyInstance, InjectOptions } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { authHeaders, buildTestApp, createHouse, createProduct, createUser, resetDb } from '../helpers';
import { createBooking, createMedia, createOrder, createReviewRow } from '../catalog/factories';

let app: FastifyInstance;
let ipCounter = 0;

/** Each request from its own address, so route rate limits (per IP) never interfere between tests. */
function inject(options: InjectOptions) {
  ipCounter += 1;
  return app.inject({ ...options, remoteAddress: `10.1.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}` });
}

const REVIEW_BODY = 'Great work, finished on time and cleaned up after.';

beforeAll(async () => {
  app = await buildTestApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  await resetDb();
});

async function bookingFixture(status: 'COMPLETED' | 'IN_PROGRESS' = 'COMPLETED') {
  const house = await createHouse();
  const customer = await createUser({ name: 'Ayesha Khan', phoneVerified: true });
  const booking = await createBooking({ customerId: customer.id, professionalId: house.teamProfileId, status });
  const lawn = await prisma.service.findUniqueOrThrow({ where: { slug: 'lawn-grass-installation' } });
  await prisma.projectService.create({ data: { projectId: booking.projectId, serviceId: lawn.id } });
  return { house, customer, booking, headers: await authHeaders(customer) };
}

async function orderFixture(status: 'DELIVERED' | 'COMPLETED' | 'OUT_FOR_DELIVERY' = 'DELIVERED') {
  const house = await createHouse();
  const customer = await createUser({ name: 'Bilal Ahmed', phoneVerified: true });
  const productA = await createProduct({ supplierId: house.storeId, name: 'Snake plant' });
  const productB = await createProduct({ supplierId: house.storeId, name: 'Clay pot' });
  const order = await createOrder({ customerId: customer.id, supplierId: house.storeId, products: [productA, productB], status });
  return { house, customer, productA, productB, order, headers: await authHeaders(customer) };
}

describe('eligibility', () => {
  it("describes a completed booking as Poday Wala's SERVICE, then reports it as reviewed", async () => {
    const { booking, house, headers } = await bookingFixture();
    const res = await inject({ method: 'GET', url: `/api/v1/reviews/eligibility?bookingId=${booking.id}`, headers });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      source: { type: 'BOOKING', id: booking.id, ref: booking.ref, status: 'COMPLETED' },
      canReview: true,
      reason: null,
      targets: [{ targetType: 'SERVICE', targetId: house.teamProfileId, name: 'Poday Wala', productId: null, reviewed: false, reviewId: null }],
    });

    const created = await inject({ method: 'POST', url: '/api/v1/reviews', headers, payload: { bookingId: booking.id, targetType: 'SERVICE', rating: 5, body: REVIEW_BODY } });
    expect(created.statusCode, created.body).toBe(201);
    const after = await inject({ method: 'GET', url: `/api/v1/reviews/eligibility?bookingId=${booking.id}`, headers });
    expect(after.json()).toMatchObject({ canReview: false, reason: 'ALREADY_REVIEWED', targets: [{ reviewed: true, reviewId: created.json().id }] });
  });

  it('explains a booking that is not completed yet', async () => {
    const { booking, headers } = await bookingFixture('IN_PROGRESS');
    const res = await inject({ method: 'GET', url: `/api/v1/reviews/eligibility?bookingId=${booking.id}`, headers });
    expect(res.json()).toMatchObject({ canReview: false, reason: 'NOT_COMPLETED' });
    expect(res.json().message).toMatch(/completed/);
  });

  it('lists only the products of a delivered order (no SUPPLIER / store target)', async () => {
    const { order, productA, productB, headers } = await orderFixture();
    const res = await inject({ method: 'GET', url: `/api/v1/reviews/eligibility?orderId=${order.id}`, headers });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ source: { type: 'ORDER', id: order.id }, canReview: true, reason: null });
    const targets = body.targets as Array<{ targetType: string; targetId: string; productId: string; name: string }>;
    expect(targets.map((target) => target.targetType)).toEqual(['PRODUCT', 'PRODUCT']);
    expect(targets.every((target) => target.productId === target.targetId)).toBe(true);
    expect(new Set(targets.map((target) => target.targetId))).toEqual(new Set([productA.id, productB.id]));
    expect(new Set(targets.map((target) => target.name))).toEqual(new Set(['Snake plant', 'Clay pot']));

    await prisma.order.update({ where: { id: order.id }, data: { status: 'OUT_FOR_DELIVERY' } });
    const pending = await inject({ method: 'GET', url: `/api/v1/reviews/eligibility?orderId=${order.id}`, headers });
    expect(pending.json()).toMatchObject({ canReview: false, reason: 'NOT_DELIVERED' });
  });

  it("403s for someone else's booking / order, 404s when unknown, 400s without exactly one id, 401 signed out", async () => {
    const { booking } = await bookingFixture();
    const { order } = await orderFixture();
    const stranger = await authHeaders(await createUser());
    for (const query of [`bookingId=${booking.id}`, `orderId=${order.id}`]) {
      const res = await inject({ method: 'GET', url: `/api/v1/reviews/eligibility?${query}`, headers: stranger });
      expect(res.statusCode).toBe(403);
    }
    const unknown = await inject({ method: 'GET', url: '/api/v1/reviews/eligibility?bookingId=01900000-0000-7000-8000-000000000000', headers: stranger });
    expect(unknown.statusCode).toBe(404);
    for (const query of ['', `bookingId=${booking.id}&orderId=${order.id}`]) {
      expect((await inject({ method: 'GET', url: `/api/v1/reviews/eligibility?${query}`, headers: stranger })).statusCode).toBe(400);
    }
    expect((await inject({ method: 'GET', url: `/api/v1/reviews/eligibility?bookingId=${booking.id}` })).statusCode).toBe(401);
  });
});

describe('create', () => {
  it('creates a SERVICE review of a booking as "Poday Wala" with the service names, and tells CATALOG staff', async () => {
    const { booking, house, headers } = await bookingFixture();
    const catalogStaff = await createUser({ roles: ['ADMIN'], adminPermissions: ['CATALOG'] });
    const ordersStaff = await createUser({ roles: ['ADMIN'], adminPermissions: ['ORDERS'] });
    const res = await inject({ method: 'POST', url: '/api/v1/reviews', headers, payload: { bookingId: booking.id, targetType: 'SERVICE', rating: 4, title: '  Good job ', body: REVIEW_BODY } });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json()).toMatchObject({
      targetType: 'PROFESSIONAL',
      target: { type: 'SERVICE', id: house.teamProfileId, name: 'Poday Wala', services: ['Lawn grass installation'] },
      rating: 4,
      title: 'Good job',
      author: { firstName: 'Ayesha' },
      isVerifiedPurchase: true,
      response: null,
    });
    expect(await prisma.professionalProfile.findUniqueOrThrow({ where: { id: house.teamProfileId } })).toMatchObject({ ratingAvg: 4, ratingCount: 1 });
    // The house account never gets notices; CATALOG staff do, with the admin route.
    expect(await prisma.notification.count({ where: { userId: house.userId } })).toBe(0);
    const notice = await prisma.notification.findFirstOrThrow({ where: { userId: catalogStaff.id, type: 'REVIEW_RECEIVED' } });
    expect(notice.data).toMatchObject({ route: '/admin/reviews', reviewId: res.json().id });
    expect(await prisma.notification.count({ where: { userId: ordersStaff.id } })).toBe(0);
  });

  it('accepts the legacy PROFESSIONAL alias for a booking; 403 when not completed or not owned; 404 unknown', async () => {
    const { booking: inProgress, headers } = await bookingFixture('IN_PROGRESS');
    const notCompleted = await inject({ method: 'POST', url: '/api/v1/reviews', headers, payload: { bookingId: inProgress.id, targetType: 'SERVICE', rating: 5, body: REVIEW_BODY } });
    expect(notCompleted.statusCode).toBe(403);
    expect(notCompleted.json().error.details).toEqual({ reason: 'NOT_COMPLETED' });

    const { booking: completed, headers: owner } = await bookingFixture();
    const stranger = await authHeaders(await createUser());
    expect((await inject({ method: 'POST', url: '/api/v1/reviews', headers: stranger, payload: { bookingId: completed.id, targetType: 'SERVICE', rating: 5, body: REVIEW_BODY } })).statusCode).toBe(403);
    const unknown = await inject({ method: 'POST', url: '/api/v1/reviews', headers, payload: { bookingId: '01900000-0000-7000-8000-000000000000', targetType: 'SERVICE', rating: 5, body: REVIEW_BODY } });
    expect(unknown.statusCode).toBe(404);
    const legacy = await inject({ method: 'POST', url: '/api/v1/reviews', headers: owner, payload: { bookingId: completed.id, targetType: 'PROFESSIONAL', rating: 5, body: REVIEW_BODY } });
    expect(legacy.statusCode, legacy.body).toBe(201);
    expect(legacy.json().target.type).toBe('SERVICE');
  });

  it('409s on a duplicate review, also under concurrent submissions', async () => {
    const { booking, house, headers } = await bookingFixture();
    const payload = { bookingId: booking.id, targetType: 'SERVICE', rating: 5, body: REVIEW_BODY };
    const results = await Promise.all(Array.from({ length: 5 }, () => inject({ method: 'POST', url: '/api/v1/reviews', headers, payload })));
    expect(results.map((result) => result.statusCode).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(await prisma.review.count({ where: { bookingId: booking.id } })).toBe(1);
    expect(await prisma.professionalProfile.findUniqueOrThrow({ where: { id: house.teamProfileId } })).toMatchObject({ ratingAvg: 5, ratingCount: 1 });
  });

  it('reviews each product of a delivered order once (no store review), updating each aggregate', async () => {
    const { order, productA, productB, headers } = await orderFixture('COMPLETED');
    const post = (payload: Record<string, unknown>) => inject({ method: 'POST', url: '/api/v1/reviews', headers, payload: { orderId: order.id, body: REVIEW_BODY, ...payload } });

    const supplier = await post({ targetType: 'SUPPLIER', rating: 3 });
    expect(supplier.statusCode).toBe(400);
    expect((await post({ targetType: 'PRODUCT', productId: productA.id, rating: 5 })).statusCode).toBe(201);
    expect((await post({ targetType: 'PRODUCT', productId: productB.id, rating: 2 })).statusCode).toBe(201);
    expect((await post({ targetType: 'PRODUCT', productId: productA.id, rating: 1 })).statusCode).toBe(409);
    expect(await prisma.review.count({ where: { targetType: 'SUPPLIER' } })).toBe(0);
    expect(await prisma.product.findUniqueOrThrow({ where: { id: productA.id } })).toMatchObject({ ratingAvg: 5, ratingCount: 1 });
    expect(await prisma.product.findUniqueOrThrow({ where: { id: productB.id } })).toMatchObject({ ratingAvg: 2, ratingCount: 1 });

    const other = await createProduct();
    const outside = await post({ targetType: 'PRODUCT', productId: other.id, rating: 5 });
    expect(outside.statusCode).toBe(400);
    expect(outside.json().error.details.fields.productId).toBeTruthy();
  });

  it('403s for an order that is not delivered yet', async () => {
    const { order, productA, headers } = await orderFixture('OUT_FOR_DELIVERY');
    const res = await inject({ method: 'POST', url: '/api/v1/reviews', headers, payload: { orderId: order.id, targetType: 'PRODUCT', productId: productA.id, rating: 5, body: REVIEW_BODY } });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.details).toEqual({ reason: 'NOT_DELIVERED' });
  });

  it('validates the body', async () => {
    const { booking, headers } = await bookingFixture();
    const { order } = await orderFixture();
    const cases: Array<Record<string, unknown>> = [
      { bookingId: booking.id, targetType: 'SERVICE', rating: 6, body: REVIEW_BODY },
      { bookingId: booking.id, targetType: 'SERVICE', rating: 0, body: REVIEW_BODY },
      { bookingId: booking.id, targetType: 'SERVICE', rating: 4.5, body: REVIEW_BODY },
      { bookingId: booking.id, targetType: 'SERVICE', rating: 5, body: 'short' },
      { bookingId: booking.id, targetType: 'SUPPLIER', rating: 5, body: REVIEW_BODY },
      { bookingId: booking.id, targetType: 'PRODUCT', productId: booking.id, rating: 5, body: REVIEW_BODY },
      { orderId: order.id, targetType: 'SERVICE', rating: 5, body: REVIEW_BODY },
      { orderId: order.id, targetType: 'PRODUCT', rating: 5, body: REVIEW_BODY },
      { bookingId: booking.id, orderId: order.id, targetType: 'SERVICE', rating: 5, body: REVIEW_BODY },
      { targetType: 'SERVICE', rating: 5, body: REVIEW_BODY },
    ];
    for (const payload of cases) {
      const res = await inject({ method: 'POST', url: '/api/v1/reviews', headers, payload });
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
    expect((await inject({ method: 'POST', url: '/api/v1/reviews', payload: cases[0] })).statusCode).toBe(401);
  });

  it("attaches only the author's own unused REVIEW_PHOTO uploads", async () => {
    const { booking, customer, house, headers } = await bookingFixture();
    const stranger = await createUser();
    const own = await createMedia(customer.id, 'REVIEW_PHOTO');
    const foreign = await createMedia(stranger.id, 'REVIEW_PHOTO');
    const wrongKind = await createMedia(customer.id, 'AVATAR');
    const base = { bookingId: booking.id, targetType: 'SERVICE', rating: 5, body: REVIEW_BODY };
    for (const photoMediaIds of [[foreign.id], [wrongKind.id], [own.id, own.id]]) {
      expect((await inject({ method: 'POST', url: '/api/v1/reviews', headers, payload: { ...base, photoMediaIds } })).statusCode).toBe(400);
    }
    const ok = await inject({ method: 'POST', url: '/api/v1/reviews', headers, payload: { ...base, photoMediaIds: [own.id] } });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json().photos).toEqual([expect.objectContaining({ id: own.id, url: expect.stringContaining(own.storageKey) })]);
    const booking2 = await createBooking({ customerId: customer.id, professionalId: house.teamProfileId });
    const reuse = await inject({ method: 'POST', url: '/api/v1/reviews', headers, payload: { ...base, bookingId: booking2.id, photoMediaIds: [own.id] } });
    expect(reuse.statusCode).toBe(400);
  });
});

describe('read, respond and report', () => {
  it('lists SERVICE and PRODUCT reviews with a rating summary, filters and sorts; other targets are refused', async () => {
    const house = await createHouse();
    const author = await createUser({ name: 'Sana Malik' });
    const customer = await createUser();
    const booking = await createBooking({ customerId: customer.id, professionalId: house.teamProfileId });
    const fountain = await prisma.service.findUniqueOrThrow({ where: { slug: 'fountain-installation' } });
    await prisma.projectService.create({ data: { projectId: booking.projectId, serviceId: fountain.id } });
    const old = await createReviewRow({ authorUserId: author.id, targetType: 'PROFESSIONAL', targetId: house.teamProfileId, rating: 2, createdAt: new Date(Date.now() - 86_400_000) });
    const recent = await createReviewRow({ authorUserId: customer.id, targetType: 'PROFESSIONAL', targetId: house.teamProfileId, rating: 5, bookingId: booking.id });
    const flagged = await createReviewRow({ authorUserId: author.id, targetType: 'PROFESSIONAL', targetId: house.teamProfileId, rating: 4, status: 'FLAGGED', createdAt: new Date(Date.now() - 3_600_000) });
    await createReviewRow({ authorUserId: author.id, targetType: 'PROFESSIONAL', targetId: house.teamProfileId, rating: 1, status: 'HIDDEN' });

    const res = await inject({ method: 'GET', url: '/api/v1/reviews?targetType=SERVICE' });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().items.map((item: { id: string }) => item.id)).toEqual([recent.id, flagged.id, old.id]);
    expect(res.json().items[0].target).toMatchObject({ type: 'SERVICE', name: 'Poday Wala', services: ['Fountain installation'] });
    expect(res.json().summary).toMatchObject({ ratingCount: 3, distribution: { '2': 1, '4': 1, '5': 1 } });
    const low = await inject({ method: 'GET', url: '/api/v1/reviews?targetType=SERVICE&sort=rating_low' });
    expect(low.json().items[0].id).toBe(old.id);
    const byService = await inject({ method: 'GET', url: `/api/v1/reviews?targetType=SERVICE&serviceId=${fountain.id}` });
    expect(byService.json().items.map((item: { id: string }) => item.id)).toEqual([recent.id]);
    expect(byService.json().summary.ratingCount).toBe(1);

    const product = await createProduct({ supplierId: house.storeId });
    const productReview = await createReviewRow({ authorUserId: author.id, targetType: 'PRODUCT', targetId: product.id, rating: 4 });
    const products = await inject({ method: 'GET', url: `/api/v1/reviews?targetType=PRODUCT&targetId=${product.id}` });
    expect(products.json().items.map((item: { id: string }) => item.id)).toEqual([productReview.id]);
    expect(products.json().items[0].target).toMatchObject({ type: 'PRODUCT', id: product.id, services: [] });

    for (const query of ['targetType=SUPPLIER&targetId=' + house.storeId, 'targetType=PROFESSIONAL&targetId=' + house.teamProfileId, 'targetType=PRODUCT']) {
      expect((await inject({ method: 'GET', url: `/api/v1/reviews?${query}` })).statusCode, query).toBe(400);
    }
    // A legacy store review is never shown.
    const storeReview = await createReviewRow({ authorUserId: author.id, targetType: 'SUPPLIER', targetId: house.storeId, rating: 5 });
    expect((await inject({ method: 'GET', url: `/api/v1/reviews/${storeReview.id}` })).statusCode).toBe(404);
  });

  it('lets only staff with CATALOG reply, once, as "Poday Wala"', async () => {
    const { booking, headers } = await bookingFixture();
    const created = await inject({ method: 'POST', url: '/api/v1/reviews', headers, payload: { bookingId: booking.id, targetType: 'SERVICE', rating: 3, body: REVIEW_BODY } });
    const reviewId = created.json().id as string;

    expect((await inject({ method: 'POST', url: `/api/v1/reviews/${reviewId}/response`, headers, payload: { body: 'Thanks!' } })).statusCode).toBe(403);
    const ordersStaff = await createUser({ roles: ['ADMIN'], adminPermissions: ['ORDERS'] });
    expect((await inject({ method: 'POST', url: `/api/v1/reviews/${reviewId}/response`, headers: await authHeaders(ordersStaff), payload: { body: 'Thanks!' } })).statusCode).toBe(403);

    const staff = await authHeaders(await createUser({ roles: ['ADMIN'], adminPermissions: ['CATALOG'] }));
    const reply = await inject({ method: 'POST', url: `/api/v1/reviews/${reviewId}/response`, headers: staff, payload: { body: 'Thank you for the feedback.' } });
    expect(reply.statusCode, reply.body).toBe(200);
    expect(reply.json().response).toMatchObject({ body: 'Thank you for the feedback.', authorName: 'Poday Wala' });
    expect((await inject({ method: 'POST', url: `/api/v1/reviews/${reviewId}/response`, headers: staff, payload: { body: 'Again' } })).statusCode).toBe(409);
    const notice = await prisma.notification.findFirstOrThrow({ where: { type: 'REVIEW_RESPONSE' } });
    expect(notice.body).toBe('Poday Wala replied to your review.');
  });

  it('lets a super admin reply to a product review', async () => {
    const { order, productA, headers } = await orderFixture();
    const created = await inject({ method: 'POST', url: '/api/v1/reviews', headers, payload: { orderId: order.id, targetType: 'PRODUCT', productId: productA.id, rating: 5, body: REVIEW_BODY } });
    const superAdmin = await createUser({ roles: ['ADMIN'], adminPermissions: ['SUPER_ADMIN'] });
    const reply = await inject({ method: 'POST', url: `/api/v1/reviews/${created.json().id}/response`, headers: await authHeaders(superAdmin), payload: { body: 'Glad you like it.' } });
    expect(reply.statusCode, reply.body).toBe(200);
  });

  it('flags a reported review for moderation without hiding it; idempotent per user', async () => {
    const house = await createHouse();
    const author = await createUser();
    const review = await createReviewRow({ authorUserId: author.id, targetType: 'PROFESSIONAL', targetId: house.teamProfileId, rating: 1 });
    const reporterA = await authHeaders(await createUser());
    const reporterB = await authHeaders(await createUser());

    expect((await inject({ method: 'POST', url: `/api/v1/reviews/${review.id}/report`, headers: await authHeaders(author), payload: { reason: 'SPAM' } })).statusCode).toBe(403);
    expect((await inject({ method: 'POST', url: `/api/v1/reviews/${review.id}/report`, headers: reporterA, payload: { reason: 'I_DISLIKE_IT' } })).statusCode).toBe(400);
    const first = await inject({ method: 'POST', url: `/api/v1/reviews/${review.id}/report`, headers: reporterA, payload: { reason: 'FALSE_INFORMATION', details: 'Never worked with them.' } });
    expect(first.json()).toEqual({ reviewId: review.id, reported: true, alreadyReported: false });
    expect((await inject({ method: 'POST', url: `/api/v1/reviews/${review.id}/report`, headers: reporterA, payload: { reason: 'SPAM' } })).json().alreadyReported).toBe(true);
    await inject({ method: 'POST', url: `/api/v1/reviews/${review.id}/report`, headers: reporterB, payload: { reason: 'OFFENSIVE' } });

    expect(await prisma.review.findUniqueOrThrow({ where: { id: review.id } })).toMatchObject({ status: 'FLAGGED', reportCount: 2 });
    const listed = await inject({ method: 'GET', url: '/api/v1/reviews?targetType=SERVICE' });
    expect(listed.json().items.map((item: { id: string }) => item.id)).toEqual([review.id]);

    await prisma.review.update({ where: { id: review.id }, data: { status: 'HIDDEN' } });
    expect((await inject({ method: 'POST', url: `/api/v1/reviews/${review.id}/report`, headers: reporterB, payload: { reason: 'SPAM' } })).statusCode).toBe(404);
    expect((await inject({ method: 'GET', url: `/api/v1/reviews/${review.id}` })).statusCode).toBe(404);
  });
});
