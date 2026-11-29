/**
 * Admin service-request inbox (PROJECTS): stage / assignee / site-visit filters, detail, notes, quotation
 * validation + withdraw, and permission checks (403 without PROJECTS, 403 for FIELD_TEAM-only logins).
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { buildTestApp, createHouse, resetDb } from '../helpers';
import { customerWithAddress, projectBody, quotationBody, submittedProject } from '../projects/helpers';
import { Api, createStaff, OFFICE_PERMISSIONS } from './helpers';

describe('admin service requests', () => {
  let app: FastifyInstance;
  let api: Api;
  let ops: User;
  let customer: User;
  let p1: string;
  let p2: string;

  beforeAll(async () => {
    await resetDb();
    app = await buildTestApp();
    api = new Api(app);
    await createHouse();
    ops = await createStaff(['PROJECTS']);
    customer = (await customerWithAddress()).user;
    p1 = (await submittedProject(api, customer)).id;
    p2 = (await submittedProject(api, customer, { title: 'Garden lights' })).id;
    await api.ok(customer, 'POST', '/api/v1/projects', await projectBody({ title: 'Just a draft' }), 201);
  });

  afterAll(async () => {
    await app.close();
  });

  it('lists requests by stage, assignee and site visit (drafts are never shown)', async () => {
    const all = await api.ok<{ items: Array<{ id: string; title: string; stage: string; customer: { phoneMasked: string | null } }>; total: number }>(ops, 'GET', '/api/v1/admin/projects');
    expect(all.total).toBe(2);
    expect(all.items.every((i) => i.stage === 'NEW')).toBe(true);
    expect(all.items[0]?.customer.phoneMasked).toMatch(/\*/);
    await api.ok(ops, 'POST', `/api/v1/admin/projects/${p1}/assign`, { staffUserId: ops.id });
    expect((await api.ok<{ items: Array<{ id: string }> }>(ops, 'GET', '/api/v1/admin/projects?assignedTo=me')).items.map((i) => i.id)).toEqual([p1]);
    expect((await api.ok<{ items: Array<{ id: string }> }>(ops, 'GET', '/api/v1/admin/projects?assignedTo=none')).items.map((i) => i.id)).toEqual([p2]);
    await api.ok(ops, 'POST', `/api/v1/admin/projects/${p2}/site-visit`, { at: new Date(Date.now() + 60_000).toISOString() });
    await prisma.project.update({ where: { id: p2 }, data: { siteVisitAt: new Date() } });
    expect((await api.ok<{ items: Array<{ id: string }> }>(ops, 'GET', '/api/v1/admin/projects?siteVisit=today')).items.map((i) => i.id)).toEqual([p2]);
    await api.ok(ops, 'POST', `/api/v1/admin/projects/${p1}/assign`, { staffUserId: null });
    expect((await api.ok<{ assignedStaff: null }>(ops, 'GET', `/api/v1/admin/projects/${p1}`)).assignedStaff).toBeNull();
    expect((await api.call(ops, 'GET', '/api/v1/admin/projects?stage=SOON')).statusCode).toBe(400);
  });

  it('returns the full request with photos, address and actions; notes need the entity permission', async () => {
    const detail = await api.ok<{ addressText: string; address: unknown; photos: unknown[]; quotationHistory: unknown[]; conversationId: string | null; actions: { canQuote: boolean; canDecline: boolean } }>(ops, 'GET', `/api/v1/admin/projects/${p1}`);
    expect(detail.addressText).toContain('F-7');
    expect(detail.actions).toMatchObject({ canQuote: true, canDecline: true });
    expect(detail.quotationHistory).toEqual([]);
    const note = await api.call(ops, 'POST', '/api/v1/admin/notes', { entityType: 'Project', entityId: p1, body: 'Customer prefers mornings.' });
    expect(note.statusCode).toBe(201);
    expect(note.json().author.name).toBeTruthy();
    const orders = await createStaff(['ORDERS']);
    expect((await api.call(orders, 'POST', '/api/v1/admin/notes', { entityType: 'Project', entityId: p1, body: 'Not allowed' })).statusCode).toBe(403);
    expect((await api.ok<{ items: unknown[] }>(ops, 'GET', `/api/v1/admin/notes?entityType=Project&entityId=${p1}`)).items).toHaveLength(1);
  });

  it('validates the quotation, then withdraws it (request back to NEW)', async () => {
    const bad = await api.call(ops, 'POST', `/api/v1/admin/projects/${p1}/quotation`, quotationBody({ lineItems: [] }));
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.details.fields).toHaveProperty('lineItems');
    const quote = await api.ok<{ id: string }>(ops, 'POST', `/api/v1/admin/projects/${p1}/quotation`, quotationBody(), 201);
    expect((await api.ok<{ items: Array<{ id: string }> }>(ops, 'GET', '/api/v1/admin/projects?stage=QUOTED')).items.map((i) => i.id)).toEqual([p1]);
    const withdrawn = await api.ok<{ status: string }>(ops, 'POST', `/api/v1/admin/quotations/${quote.id}/withdraw`, { reason: 'Prices changed' });
    expect(withdrawn.status).toBe('WITHDRAWN');
    expect((await prisma.project.findUniqueOrThrow({ where: { id: p1 } })).status).toBe('AWAITING_QUOTATIONS');
    const list = await api.ok<{ items: Array<{ id: string; label: string }> }>(ops, 'GET', `/api/v1/admin/quotations?projectId=${p1}`);
    expect(list.items[0]).toMatchObject({ id: quote.id, label: 'Poday Wala quotation' });
    expect(await prisma.auditLog.count({ where: { entityId: quote.id, action: { in: ['admin.quotation.submit', 'admin.quotation.withdraw'] } } })).toBe(2);
    expect((await api.call(ops, 'PUT', '/api/v1/admin/quotations/0199a1b2-0000-7000-8000-000000000000', quotationBody())).statusCode).toBe(404);
  });

  it('refuses every request route without PROJECTS', async () => {
    const routes: Array<['GET' | 'POST' | 'PUT', string]> = [
      ['GET', '/api/v1/admin/projects'],
      ['GET', `/api/v1/admin/projects/${p1}`],
      ['POST', `/api/v1/admin/projects/${p1}/assign`],
      ['POST', `/api/v1/admin/projects/${p1}/site-visit`],
      ['POST', `/api/v1/admin/projects/${p1}/decline`],
      ['POST', `/api/v1/admin/projects/${p1}/quotation`],
      ['PUT', `/api/v1/admin/quotations/${p1}`],
      ['POST', `/api/v1/admin/quotations/${p1}/withdraw`],
      ['GET', '/api/v1/admin/quotations'],
      ['GET', '/api/v1/admin/bookings'],
      ['GET', '/api/v1/admin/calendar'],
    ];
    const outsiders = [...(await Promise.all(OFFICE_PERMISSIONS.filter((p) => p !== 'PROJECTS').map((p) => createStaff([p])))), await createStaff(['FIELD_TEAM'])];
    for (const user of outsiders) {
      for (const [method, url] of routes) {
        const response = await api.call(user, method, url, method === 'GET' ? undefined : {});
        expect(response.statusCode, `${user.adminPermissions.join(',')} ${method} ${url}`).toBe(403);
      }
    }
    expect((await api.call(customer, 'GET', '/api/v1/admin/projects')).statusCode).toBe(403);
  });
});
