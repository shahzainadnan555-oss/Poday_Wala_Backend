/**
 * WS2-C: reviews moderation (docs/api/admin.md §15) - CATALOG.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { House } from '../../src/lib/house';
import { buildTestApp, createHouse, createProduct, createUser, getCity, prisma, resetDb, uniqueSuffix } from '../helpers';
import { Api, createStaff } from './helpers';

let app: FastifyInstance;
let api: Api;
let house: House;

const ref = (p: string) => `PW-${p}-${uniqueSuffix().toUpperCase().slice(-8)}`;
const BASE = '/api/v1/admin/reviews';

beforeAll(async () => {
  app = await buildTestApp();
  api = new Api(app);
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  await resetDb();
  house = await createHouse();
});

async function seed() {
  const customer = await createUser({ name: 'Sara Ahmed' });
  const reporter = await createUser();
  const product = await createProduct({ supplierId: house.storeId, name: 'Money plant' });
  const good = await prisma.review.create({ data: { authorUserId: customer.id, targetType: 'PRODUCT', productId: product.id, rating: 5, body: 'Lovely plant' } });
  const bad = await prisma.review.create({ data: { authorUserId: customer.id, targetType: 'PRODUCT', productId: product.id, rating: 1, body: 'Rude words', status: 'FLAGGED', reportCount: 1, lastReportedAt: new Date() } });
  await prisma.reviewReport.create({ data: { reviewId: bad.id, reporterUserId: reporter.id, reason: 'OFFENSIVE' } });
  await prisma.product.update({ where: { id: product.id }, data: { ratingAvg: 3, ratingCount: 2 } });

  const city = await getCity();
  const service = await prisma.service.findFirstOrThrow({ where: { active: true } });
  const project = await prisma.project.create({ data: { ref: ref('PRJ'), customerId: customer.id, title: 'Lawn', cityId: city.id, status: 'COMPLETED', services: { create: [{ serviceId: service.id }] } } });
  const booking = await prisma.booking.create({ data: { ref: ref('BKG'), projectId: project.id, customerId: customer.id, professionalId: house.teamProfileId, totalAmount: 1000, commissionRateBps: 10_000, paymentPlan: 'FULL_UPFRONT', status: 'COMPLETED' } });
  const serviceReview = await prisma.review.create({ data: { authorUserId: customer.id, targetType: 'PROFESSIONAL', professionalId: house.teamProfileId, bookingId: booking.id, rating: 4, body: 'Great team' } });
  return { customer, product, good, bad, serviceReview, service, booking };
}

describe('admin reviews - access', () => {
  it('401 without session, 403 without CATALOG and for FIELD_TEAM-only', async () => {
    const { bad } = await seed();
    const routes: Array<['GET' | 'POST', string, unknown]> = [
      ['GET', BASE, undefined],
      ['POST', `${BASE}/${bad.id}/hide`, { reason: 'Offensive' }],
      ['POST', `${BASE}/${bad.id}/publish`, {}],
      ['POST', `${BASE}/${bad.id}/respond`, { body: 'Thanks' }],
    ];
    const other = await createStaff(['ORDERS', 'FINANCE', 'MARKETING']);
    const crew = await createStaff(['FIELD_TEAM']);
    for (const [method, url, payload] of routes) {
      expect((await api.call(null, method, url, payload)).statusCode, url).toBe(401);
      expect((await api.call(other, method, url, payload)).statusCode, url).toBe(403);
      expect((await api.call(crew, method, url, payload)).statusCode, url).toBe(403);
    }
  });

  it('400 on invalid input, 404 on unknown review', async () => {
    const { bad } = await seed();
    const cat = await createStaff(['CATALOG']);
    expect((await api.call(cat, 'GET', `${BASE}?targetType=SUPPLIER`)).statusCode).toBe(400);
    expect((await api.call(cat, 'GET', `${BASE}?status=GONE`)).statusCode).toBe(400);
    expect((await api.call(cat, 'POST', `${BASE}/${bad.id}/hide`, {})).statusCode).toBe(400);
    expect((await api.call(cat, 'POST', `${BASE}/${bad.id}/respond`, { body: '' })).statusCode).toBe(400);
    expect((await api.call(cat, 'POST', `${BASE}/not-a-uuid/publish`, {})).statusCode).toBe(400);
    expect((await api.call(cat, 'POST', `${BASE}/00000000-0000-7000-8000-000000000000/publish`, {})).statusCode).toBe(404);
  });
});

describe('admin reviews - list and moderation', () => {
  it('lists product and Poday Wala service reviews with filters', async () => {
    const { bad, serviceReview, service, booking } = await seed();
    const cat = await createStaff(['CATALOG']);
    const all = await api.ok<any>(cat, 'GET', BASE);
    expect(all.total).toBe(3);

    const services = await api.ok<any>(cat, 'GET', `${BASE}?targetType=SERVICE`);
    expect(services.items).toHaveLength(1);
    expect(services.items[0]).toMatchObject({ id: serviceReview.id, status: 'PUBLISHED', bookingRef: booking.ref, target: { type: 'SERVICE', name: 'Poday Wala', services: [service.name] }, author: { firstName: 'Sara' } });
    expect(JSON.stringify(services.items[0])).not.toMatch(/Ahmed/);

    const products = await api.ok<any>(cat, 'GET', `${BASE}?targetType=PRODUCT`);
    expect(products.total).toBe(2);
    expect(products.items[0].target).toMatchObject({ type: 'PRODUCT', name: 'Money plant' });

    const reported = await api.ok<any>(cat, 'GET', `${BASE}?reported=true`);
    expect(reported.items.map((r: { id: string }) => r.id)).toEqual([bad.id]);
    expect(reported.items[0].openReports).toHaveLength(1);
    expect(reported.items[0].openReports[0].reason).toBe('OFFENSIVE');

    const flagged = await api.ok<any>(cat, 'GET', `${BASE}?status=FLAGGED`);
    expect(flagged.total).toBe(1);
  });

  it('hide refreshes the product rating, resolves reports and is audited; publish restores it', async () => {
    const { bad, product } = await seed();
    const cat = await createStaff(['CATALOG']);
    const hidden = await api.ok<any>(cat, 'POST', `${BASE}/${bad.id}/hide`, { reason: 'Offensive language' });
    expect(hidden.status).toBe('HIDDEN');
    expect(hidden.openReports).toEqual([]);
    let p = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(p.ratingCount).toBe(1);
    expect(p.ratingAvg).toBe(5);
    const hideAudit = await prisma.auditLog.findFirst({ where: { action: 'admin.review.hide', entityId: bad.id } });
    expect(hideAudit?.actorUserId).toBe(cat.id);
    expect((await api.call(cat, 'POST', `${BASE}/${bad.id}/hide`, { reason: 'Again please' })).statusCode).toBe(409);
    expect((await api.ok<any>(cat, 'GET', `${BASE}?reported=true`)).total).toBe(0);

    const published = await api.ok<any>(cat, 'POST', `${BASE}/${bad.id}/publish`, {});
    expect(published.status).toBe('PUBLISHED');
    p = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(p.ratingCount).toBe(2);
    expect(p.ratingAvg).toBe(3);
    expect(await prisma.auditLog.count({ where: { action: 'admin.review.publish', entityId: bad.id } })).toBe(1);
    expect((await api.call(cat, 'POST', `${BASE}/${bad.id}/publish`, {})).statusCode).toBe(409);
  });

  it('hiding a service review refreshes the house team rating', async () => {
    const { serviceReview } = await seed();
    const cat = await createStaff(['CATALOG']);
    await api.ok(cat, 'POST', `${BASE}/${serviceReview.id}/hide`, { reason: 'Not about our work' });
    const team = await prisma.professionalProfile.findUniqueOrThrow({ where: { id: house.teamProfileId } });
    expect(team.ratingCount).toBe(0);
  });

  it('respond stores a public reply shown as Poday Wala and audits the staff user', async () => {
    const { good } = await seed();
    const cat = await createStaff(['CATALOG'], { name: 'Staff Person' });
    const body = await api.ok<any>(cat, 'POST', `${BASE}/${good.id}/respond`, { body: 'Thank you, Sara!' });
    expect(body.response).toMatchObject({ body: 'Thank you, Sara!', authorName: 'Poday Wala' });
    expect(JSON.stringify(body)).not.toContain('Staff Person');
    const row = await prisma.review.findUniqueOrThrow({ where: { id: good.id } });
    expect(row.responseBody).toBe('Thank you, Sara!');
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'admin.review.respond', entityId: good.id } });
    expect(audit.actorUserId).toBe(cat.id);
  });
});
