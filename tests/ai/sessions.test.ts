/**
 * AI design sessions: photo validation (owner, kind, private), consent, city, credits gate; the vision
 * analysis request shape (model from config, image input, strict json_schema, store false, moderation);
 * unusable photo / moderation / provider failures; retry; listing; privacy delete (media removed).
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { getStorage } from '../../src/lib/storage';
import { authHeaders, buildTestApp, createUser, getCity, resetDb } from '../helpers';
import {
  FakeOpenAI,
  SAMPLE_TEXT_COST_MICROS,
  apiError,
  createAiOriginal,
  createMediaRow,
  createReadySession,
  designDetails,
  giveCredits,
  resetAiMode,
  sampleAnalysis,
  useOpenAiMode,
  waitForAiQueueIdle,
} from './helpers';

describe('AI design sessions', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let customer: User;
  let fake: FakeOpenAI;
  let cityId: string;

  beforeAll(async () => {
    app = await buildTestApp();
  });
  beforeEach(async () => {
    await resetDb();
    fake = new FakeOpenAI();
    useOpenAiMode(fake);
    customer = await createUser({ phoneVerified: true });
    await giveCredits(customer.id, { generation: 1, edit: 1 });
    cityId = (await getCity('islamabad')).id;
  });
  afterEach(async () => {
    await waitForAiQueueIdle();
    resetAiMode();
  });
  afterAll(async () => {
    await app.close();
  });

  const createSession = async (user: User, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/api/v1/ai/sessions', headers: await authHeaders(user), payload });

  const validPayload = (mediaId: string, extra: Record<string, unknown> = {}) => ({
    originalMediaId: mediaId,
    consent: true,
    cityId,
    details: { ...designDetails(), notes: 'Shade for the kids. Call 0300 1234567 or mail me@example.com' },
    ...extra,
  });

  it('creates a session, analyses the photo in the background and becomes READY', async () => {
    const media = await createAiOriginal(customer.id, { width: 1600, height: 1200 });
    const res = await createSession(customer, validPayload(media.id));
    expect(res.statusCode, res.body).toBe(201);
    const created = res.json();
    expect(created).toMatchObject({ status: 'ANALYZING', ref: expect.stringMatching(/^PW-AID-/), isSimulated: false, consentVersion: '2026-11-21', city: { id: cityId } });
    expect(created.originalImage.url).toContain('/media/p/');

    await waitForAiQueueIdle();
    const view = (await app.inject({ method: 'GET', url: `/api/v1/ai/sessions/${created.id}`, headers: await authHeaders(customer) })).json();
    expect(view).toMatchObject({ status: 'READY', error: null, actions: { canGenerateInitial: true, canGenerateVariation: false } });
    expect(view.analysis.summary).toBe('A sunny backyard with a lawn and boundary walls.');
    expect(view.analysis.editConstraints).toBeUndefined();

    // Moderation: notes text (contact details removed) + the photo.
    const moderation = fake.callsOf('moderations.create')[0];
    expect(moderation?.body.model).toBe('omni-moderation-latest');
    const parts = moderation?.body.input as Array<Record<string, unknown>>;
    expect(parts.map((p) => p.type)).toEqual(['text', 'image_url']);
    expect(String(parts[0]?.text)).not.toMatch(/0300|example\.com/);

    // Vision analysis request shape (openai.md §2.6 / §11).
    const analysis = fake.callsOf('responses.create')[0];
    expect(analysis).toBeDefined();
    const body = analysis?.body as Record<string, any>;
    expect(body.model).toBe('gpt-6.1-terra');
    expect(body.store).toBe(false);
    expect(body.reasoning).toEqual({ effort: 'medium' });
    expect(body.safety_identifier).toMatch(/^pw_[0-9a-f]{64}$/);
    expect(body.safety_identifier).not.toContain(customer.id);
    expect(body.text.format).toMatchObject({ type: 'json_schema', name: 'garden_analysis', strict: true });
    expect(body.text.format.schema.additionalProperties).toBe(false);
    const user = body.input[1].content;
    expect(user[1]).toMatchObject({ type: 'input_image', detail: 'high' });
    expect(user[1].image_url).toMatch(/^data:image\/jpeg;base64,/);
    expect(JSON.parse(user[0].text)).toMatchObject({ country: 'Pakistan', city: 'Islamabad' });
    expect(user[0].text).not.toContain('0300');
    expect(analysis?.options).toMatchObject({ maxRetries: 0, timeout: 120_000 });

    // Cost accounting: one AiRequest per call, the analysis priced from its usage.
    const requests = await prisma.aiRequest.findMany({ where: { sessionId: created.id }, orderBy: { createdAt: 'asc' } });
    expect(requests.map((r) => r.operation)).toEqual(['MODERATION', 'VISION_ANALYSIS']);
    const vision = requests[1];
    expect(vision).toMatchObject({ status: 'SUCCEEDED', model: 'gpt-6.1-terra', endpoint: '/v1/responses', costUsdMicros: SAMPLE_TEXT_COST_MICROS, costPkr: 5, inputTokens: 5000, outputTokens: 2500 });
    expect(vision?.id).toBe(analysis?.options?.headers?.['X-Client-Request-Id']);
    expect(requests[0]).toMatchObject({ costUsdMicros: 0, model: 'omni-moderation-latest' });
  });

  it('rejects photos that are not the caller\'s private AI_ORIGINAL uploads, and requires consent', async () => {
    const other = await createUser();
    const othersPhoto = await createAiOriginal(other.id);
    const wrongKind = await createMediaRow(customer.id, 'PROJECT_PHOTO', 'PRIVATE');
    const publicPhoto = await createMediaRow(customer.id, 'AI_ORIGINAL', 'PUBLIC');
    for (const media of [othersPhoto, wrongKind, publicPhoto]) {
      const res = await createSession(customer, validPayload(media.id));
      expect(res.statusCode, media.kind).toBe(400);
      expect(res.json().error.details.fields).toHaveProperty('originalMediaId');
    }
    const mine = await createAiOriginal(customer.id);
    const noConsent = await createSession(customer, validPayload(mine.id, { consent: false }));
    expect(noConsent.statusCode).toBe(400);
    expect(noConsent.json().error.details.fields).toHaveProperty('consent');
    const missingConsent = await createSession(customer, { originalMediaId: mine.id, cityId, details: designDetails() });
    expect(missingConsent.statusCode).toBe(400);
    const badCity = await createSession(customer, validPayload(mine.id, { cityId: '01a1ff22-e23a-75ed-a97d-000000000000' }));
    expect(badCity.statusCode).toBe(400);
    expect(badCity.json().error.details.fields).toHaveProperty('cityId');
    const halfDimensions = await createSession(customer, validPayload(mine.id, { details: designDetails({ dimensions: { lengthFt: 20 } }) }));
    expect(halfDimensions.statusCode).toBe(400);
    expect(await prisma.aiDesignSession.count()).toBe(0);
    expect(fake.calls).toHaveLength(0);
  });

  it('needs a generation credit to start (402) and a CUSTOMER role', async () => {
    const poor = await createUser({ phoneVerified: true });
    const media = await createAiOriginal(poor.id);
    const res = await createSession(poor, validPayload(media.id));
    expect(res.statusCode).toBe(402);
    expect(res.json().error).toMatchObject({ code: 'INSUFFICIENT_CREDITS', details: { creditType: 'generation', route: '/design/packages' } });
    const adminOnly = await createUser({ roles: ['ADMIN'], adminPermissions: ['SUPER_ADMIN'] });
    const forbidden = await app.inject({ method: 'GET', url: '/api/v1/ai/sessions', headers: await authHeaders(adminOnly) });
    expect(forbidden.statusCode).toBe(403);
  });

  it('an unusable photo fails the session with a friendly reason (no retry)', async () => {
    fake.analysis = () => sampleAnalysis({ usable: false, unusableReason: 'NOT_OUTDOOR' });
    const media = await createAiOriginal(customer.id);
    const created = (await createSession(customer, validPayload(media.id))).json();
    await waitForAiQueueIdle();
    const view = (await app.inject({ method: 'GET', url: `/api/v1/ai/sessions/${created.id}`, headers: await authHeaders(customer) })).json();
    expect(view).toMatchObject({ status: 'FAILED', errorCode: 'PHOTO_NOT_USABLE', canRetry: false });
    expect(view.error).toMatch(/outdoor space/);
    const retry = await app.inject({ method: 'POST', url: `/api/v1/ai/sessions/${created.id}/retry`, headers: await authHeaders(customer) });
    expect(retry.statusCode).toBe(409);
  });

  it('moderation-flagged photo/notes fail the session without calling the vision model', async () => {
    fake.moderationFlagged = true;
    const media = await createAiOriginal(customer.id);
    const created = (await createSession(customer, validPayload(media.id))).json();
    await waitForAiQueueIdle();
    const session = await prisma.aiDesignSession.findUniqueOrThrow({ where: { id: created.id } });
    expect(session).toMatchObject({ status: 'FAILED', errorCode: 'CONTENT_BLOCKED' });
    expect(fake.callsOf('responses.create')).toHaveLength(0);
  });

  it('a temporary provider failure can be retried; malformed output fails after one retry', async () => {
    fake.responseErrors = [await apiError(500, { message: 'boom', type: 'server_error' }), await apiError(503, { message: 'overloaded', code: 'server_is_overloaded' })];
    const media = await createAiOriginal(customer.id);
    const created = (await createSession(customer, validPayload(media.id))).json();
    await waitForAiQueueIdle();
    let view = (await app.inject({ method: 'GET', url: `/api/v1/ai/sessions/${created.id}`, headers: await authHeaders(customer) })).json();
    expect(view).toMatchObject({ status: 'FAILED', errorCode: 'PROVIDER_ERROR', canRetry: true });
    expect(fake.callsOf('responses.create')).toHaveLength(2);
    const failed = await prisma.aiRequest.findMany({ where: { sessionId: created.id, operation: 'VISION_ANALYSIS' } });
    expect(failed.map((r) => r.status)).toEqual(['FAILED', 'FAILED']);
    expect(failed[0]?.providerRequestId).toBe('req_err_500');

    const retry = await app.inject({ method: 'POST', url: `/api/v1/ai/sessions/${created.id}/retry`, headers: await authHeaders(customer) });
    expect(retry.statusCode).toBe(200);
    expect(retry.json().status).toBe('ANALYZING');
    await waitForAiQueueIdle();
    view = (await app.inject({ method: 'GET', url: `/api/v1/ai/sessions/${created.id}`, headers: await authHeaders(customer) })).json();
    expect(view.status).toBe('READY');

    fake.analysis = () => ({ usable: true, summary: 'missing everything else' });
    const second = (await createSession(customer, validPayload((await createAiOriginal(customer.id)).id))).json();
    await waitForAiQueueIdle();
    const malformed = await prisma.aiDesignSession.findUniqueOrThrow({ where: { id: second.id } });
    expect(malformed).toMatchObject({ status: 'FAILED', errorCode: 'MALFORMED_OUTPUT' });
  });

  it('lists only the caller\'s sessions; other users get 404', async () => {
    const mine = await createReadySession(customer);
    const other = await createUser();
    const theirs = await createReadySession(other);
    const list = (await app.inject({ method: 'GET', url: '/api/v1/ai/sessions', headers: await authHeaders(customer) })).json();
    expect(list).toMatchObject({ total: 1, items: [{ id: mine.id, status: 'READY', spaceTypeLabel: 'Backyard', styleLabel: 'Modern' }] });
    for (const [method, url] of [
      ['GET', `/api/v1/ai/sessions/${theirs.id}`],
      ['DELETE', `/api/v1/ai/sessions/${theirs.id}`],
      ['POST', `/api/v1/ai/sessions/${theirs.id}/retry`],
    ] as const) {
      const res = await app.inject({ method, url, headers: await authHeaders(customer) });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
  });

  it('DELETE removes the session, its designs and the stored images (privacy)', async () => {
    const session = await createReadySession(customer);
    const result = await app.inject({ method: 'POST', url: `/api/v1/ai/sessions/${session.id}/generations`, headers: await authHeaders(customer), payload: { kind: 'INITIAL' } });
    expect(result.statusCode, result.body).toBe(201);
    await waitForAiQueueIdle();
    const generation = await prisma.aiGeneration.findFirstOrThrow({ where: { sessionId: session.id } });
    expect(generation.status).toBe('SUCCEEDED');
    const media = await prisma.mediaAsset.findMany({ where: { id: { in: [session.originalMediaId, generation.resultMediaId ?? ''] } } });
    expect(media).toHaveLength(2);
    for (const m of media) expect(await getStorage().exists(m.storageKey, m.visibility)).toBe(true);
    const requestCount = await prisma.aiRequest.count({ where: { sessionId: session.id } });

    const res = await app.inject({ method: 'DELETE', url: `/api/v1/ai/sessions/${session.id}`, headers: await authHeaders(customer) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ deleted: true, deletedImages: 2, keptImages: 0 });
    expect(await prisma.aiDesignSession.count({ where: { id: session.id } })).toBe(0);
    expect(await prisma.aiGeneration.count({ where: { sessionId: session.id } })).toBe(0);
    expect(await prisma.mediaAsset.count({ where: { id: { in: media.map((m) => m.id) } } })).toBe(0);
    for (const m of media) expect(await getStorage().exists(m.storageKey, m.visibility)).toBe(false);
    // Cost records survive (detached from the deleted session).
    expect(await prisma.aiRequest.count({ where: { userId: customer.id } })).toBeGreaterThanOrEqual(requestCount);
    expect((await app.inject({ method: 'GET', url: `/api/v1/ai/sessions/${session.id}`, headers: await authHeaders(customer) })).statusCode).toBe(404);
  });

  it('DELETE answers 409 while an analysis or a generation is in progress', async () => {
    const analysing = await createReadySession(customer);
    await prisma.aiDesignSession.update({ where: { id: analysing.id }, data: { status: 'ANALYZING' } });
    const res = await app.inject({ method: 'DELETE', url: `/api/v1/ai/sessions/${analysing.id}`, headers: await authHeaders(customer) });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.details.reason).toBe('WORK_IN_PROGRESS');
    const generating = await createReadySession(customer);
    await prisma.aiGeneration.create({ data: { sessionId: generating.id, kind: 'INITIAL', prompt: 'p', model: 'm', status: 'QUEUED' } });
    const busy = await app.inject({ method: 'DELETE', url: `/api/v1/ai/sessions/${generating.id}`, headers: await authHeaders(customer) });
    expect(busy.statusCode).toBe(409);
    expect(await prisma.aiDesignSession.count({ where: { id: { in: [analysing.id, generating.id] } } })).toBe(2);
  });
});
