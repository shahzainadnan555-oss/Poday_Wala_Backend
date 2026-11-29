import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { MAX_SAVED_ESTIMATES_PER_USER } from '../../src/modules/estimator/service';
import { authHeaders, buildTestApp, createSupplier, createUser, getCity, resetDb } from '../helpers';
import { createEstimatorProduct, seedStandardRateCards } from './factories';

describe('saved estimates and "request a quote"', () => {
  let app: FastifyInstance;
  let islamabadId: string;
  let paverId: string;

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
    await seedStandardRateCards();
    islamabadId = (await getCity('islamabad')).id;
    const supplier = (await createSupplier()).supplier.id;
    paverId = (
      await createEstimatorProduct({ supplierId: supplier, categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers', unitCode: 'PER_SQ_FT', price: 85, minOrderQty: 100, stepQty: 10, stockQuantity: 30_000 })
    ).id;
  });

  const saveBody = () => ({
    calculator: 'pavers',
    cityId: islamabadId,
    productId: paverId,
    inputs: { area: { mode: 'DIMENSIONS', length: 30, width: 15, unit: 'FT' }, groundPreparation: true },
  });

  it('requires sign-in for saved estimates', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/v1/estimator/saved', payload: saveBody() })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/v1/estimator/saved' })).statusCode).toBe(401);
  });

  it('saves a server-computed estimate (client totals are ignored), lists, opens and deletes it', async () => {
    const user = await createUser();
    const headers = await authHeaders(user);
    const created = await app.inject({ method: 'POST', url: '/api/v1/estimator/saved', headers, payload: { ...saveBody(), total: 1, result: { total: 1 } } });
    expect(created.statusCode).toBe(201);
    const saved = created.json();
    expect(saved).toMatchObject({
      name: 'Pavers - 30 ft × 15 ft (450 sq ft) of paving',
      calculator: 'pavers',
      calculatorLabel: 'Pavers',
      total: 40_800 + 500 + 20_250 + 10_000,
      status: 'COMPLETE',
      projectId: null,
      project: null,
      request: { calculator: 'pavers', cityId: islamabadId, areaId: null, productId: paverId, inputs: { groundPreparation: true, installation: true, transport: false, transportLoads: 1 } },
      result: { label: 'INDICATIVE_ESTIMATE', total: 71_550 },
    });

    const list = await app.inject({ method: 'GET', url: '/api/v1/estimator/saved', headers });
    expect(list.json()).toMatchObject({ total: 1, items: [{ id: saved.id, total: 71_550, lineCount: 4, missingCount: 0, city: { name: 'Islamabad' } }] });
    expect(list.json().items[0].result).toBeUndefined();

    const one = await app.inject({ method: 'GET', url: `/api/v1/estimator/saved/${saved.id}`, headers });
    expect(one.json().result.lines).toHaveLength(4);

    const stranger = await authHeaders(await createUser());
    expect((await app.inject({ method: 'GET', url: `/api/v1/estimator/saved/${saved.id}`, headers: stranger })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/api/v1/estimator/saved/${saved.id}`, headers: stranger })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/v1/estimator/saved', headers: stranger })).json().total).toBe(0);

    expect((await app.inject({ method: 'DELETE', url: `/api/v1/estimator/saved/${saved.id}`, headers })).statusCode).toBe(204);
    expect(await prisma.savedEstimate.count()).toBe(0);
  });

  it('validates saved estimate requests like the estimate endpoint', async () => {
    const headers = await authHeaders(await createUser());
    const bad = await app.inject({ method: 'POST', url: '/api/v1/estimator/saved', headers, payload: { ...saveBody(), calculator: 'fountains' } });
    expect(bad.statusCode).toBe(400);
    const badInputs = await app.inject({ method: 'POST', url: '/api/v1/estimator/saved', headers, payload: { ...saveBody(), inputs: {} } });
    expect(badInputs.statusCode).toBe(400);
    expect(badInputs.json().error.details.fields['inputs.area']).toBeDefined();
  });

  it(`keeps at most ${MAX_SAVED_ESTIMATES_PER_USER} saved estimates per user`, async () => {
    const user = await createUser();
    await prisma.savedEstimate.createMany({
      data: Array.from({ length: MAX_SAVED_ESTIMATES_PER_USER }, () => ({ userId: user.id, calculator: 'pavers', inputs: {}, result: {} })),
    });
    const res = await app.inject({ method: 'POST', url: '/api/v1/estimator/saved', headers: await authHeaders(user), payload: saveBody() });
    expect(res.statusCode).toBe(409);
  });

  it('request-quote creates ONE draft project (source MANUAL, indicative estimate attached) and returns the wizard route', async () => {
    const user = await createUser();
    const headers = await authHeaders(user);
    const saved = (await app.inject({ method: 'POST', url: '/api/v1/estimator/saved', headers, payload: saveBody() })).json();

    const first = await app.inject({ method: 'POST', url: `/api/v1/estimator/saved/${saved.id}/request-quote`, headers });
    expect(first.statusCode).toBe(201);
    const body = first.json();
    expect(body).toMatchObject({ status: 'DRAFT', created: true, projectRef: expect.stringMatching(/^PW-PRJ-/) });
    expect(body.route).toBe(`/request/new?projectId=${body.projectId}`);

    const project = await prisma.project.findUniqueOrThrow({
      where: { id: body.projectId },
      include: { categories: { include: { category: true } }, services: { include: { service: true } } },
    });
    expect(project).toMatchObject({ customerId: user.id, status: 'DRAFT', source: 'MANUAL', cityId: islamabadId, areaSqft: 450, title: 'Paving - 450 sq ft' });
    expect(project.description).toContain('Indicative estimate Rs 71,550');
    expect(project.indicativeEstimate).toMatchObject({ label: 'INDICATIVE_ESTIMATE', source: 'ESTIMATOR', savedEstimateId: saved.id, total: 71_550, calculator: 'pavers' });
    expect(project.materialsList).toEqual([expect.objectContaining({ productId: paverId, quantity: 480, unit: 'sq ft', unitPrice: 85, amount: 40_800 })]);
    expect(project.categories.map((c) => c.category.slug).sort()).toEqual(['groundwork-leveling', 'pavers-hard-landscaping']);
    expect(project.services.map((s) => s.service.slug).sort()).toEqual(['ground-leveling', 'paver-installation']);

    const again = await app.inject({ method: 'POST', url: `/api/v1/estimator/saved/${saved.id}/request-quote`, headers });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ projectId: body.projectId, created: false });
    const concurrent = await Promise.all([1, 2, 3].map(() => app.inject({ method: 'POST', url: `/api/v1/estimator/saved/${saved.id}/request-quote`, headers })));
    expect(new Set(concurrent.map((r) => r.json().projectId))).toEqual(new Set([body.projectId]));
    expect(await prisma.project.count({ where: { customerId: user.id } })).toBe(1);

    const reopened = await app.inject({ method: 'GET', url: `/api/v1/estimator/saved/${saved.id}`, headers });
    expect(reopened.json().project).toEqual({ id: body.projectId, ref: body.projectRef, status: 'DRAFT', route: body.route });

    // A cancelled project does not block a new request.
    await prisma.project.update({ where: { id: body.projectId }, data: { status: 'CANCELLED' } });
    const fresh = await app.inject({ method: 'POST', url: `/api/v1/estimator/saved/${saved.id}/request-quote`, headers });
    expect(fresh.statusCode).toBe(201);
    expect(fresh.json().projectId).not.toBe(body.projectId);

    // Deleting the saved estimate keeps the project.
    await app.inject({ method: 'DELETE', url: `/api/v1/estimator/saved/${saved.id}`, headers });
    expect(await prisma.project.count({ where: { id: fresh.json().projectId } })).toBe(1);
  });

  it('request-quote is for the owner\'s estimates and customers only', async () => {
    const owner = await createUser();
    const saved = (await app.inject({ method: 'POST', url: '/api/v1/estimator/saved', headers: await authHeaders(owner), payload: saveBody() })).json();
    const stranger = await createUser();
    expect((await app.inject({ method: 'POST', url: `/api/v1/estimator/saved/${saved.id}/request-quote`, headers: await authHeaders(stranger) })).statusCode).toBe(404);

    const proOnly = await createUser({ roles: ['PROFESSIONAL'] });
    const proSaved = (await app.inject({ method: 'POST', url: '/api/v1/estimator/saved', headers: await authHeaders(proOnly), payload: saveBody() })).json();
    const forbidden = await app.inject({ method: 'POST', url: `/api/v1/estimator/saved/${proSaved.id}/request-quote`, headers: await authHeaders(proOnly) });
    expect(forbidden.statusCode).toBe(403);
    expect(await prisma.project.count()).toBe(0);
  });
});
