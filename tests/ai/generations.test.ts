/**
 * AI generations: credits (consume / refund / 402), limits (daily, concurrency, global budget), OpenAI
 * request shapes (image edit with the original photo, strict recommendation schema with real catalog
 * refs, edit = parent design + original photo), structured-output validation (hallucinated ids dropped,
 * malformed output → FAILED + refund), cost accounting from usage, moderation rejection, save / designs,
 * convert-to-project, stale-work recovery and the dev simulator.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type AiDesignSession, type User } from '../../src/lib/db';
import { setSetting } from '../../src/lib/settings';
import { recoverStaleAiWork } from '../../src/modules/ai/pipeline';
import { authHeaders, buildTestApp, createUser, resetDb } from '../helpers';
import {
  FakeOpenAI,
  SAMPLE_IMAGE_COST_MICROS,
  SAMPLE_TEXT_COST_MICROS,
  apiError,
  createCatalogFixtures,
  createReadySession,
  giveCredits,
  resetAiMode,
  useOpenAiMode,
  useSimulatorMode,
  waitForAiQueueIdle,
  walletOf,
} from './helpers';

type Fixtures = Awaited<ReturnType<typeof createCatalogFixtures>>;

describe('AI generations', { timeout: 120_000 }, () => {
  let app: FastifyInstance;
  let customer: User;
  let fake: FakeOpenAI;
  let catalog: Fixtures;
  let session: AiDesignSession;

  beforeAll(async () => {
    app = await buildTestApp();
  });
  beforeEach(async () => {
    await resetDb();
    fake = new FakeOpenAI();
    useOpenAiMode(fake);
    customer = await createUser({ phoneVerified: true });
    catalog = await createCatalogFixtures();
    session = await createReadySession(customer);
  });
  afterEach(async () => {
    await waitForAiQueueIdle();
    resetAiMode();
  });
  afterAll(async () => {
    await app.close();
  });

  const generate = async (user: User, sessionId: string, payload: Record<string, unknown> = { kind: 'INITIAL' }) =>
    app.inject({ method: 'POST', url: `/api/v1/ai/sessions/${sessionId}/generations`, headers: await authHeaders(user), payload });
  const getGeneration = async (user: User, id: string) => (await app.inject({ method: 'GET', url: `/api/v1/ai/generations/${id}`, headers: await authHeaders(user) })).json();

  async function succeededInitial(): Promise<string> {
    await giveCredits(customer.id, { generation: 1, edit: 1 });
    const res = await generate(customer, session.id);
    expect(res.statusCode, res.body).toBe(201);
    await waitForAiQueueIdle();
    const id = res.json().generation.id as string;
    expect((await getGeneration(customer, id)).status).toBe('SUCCEEDED');
    return id;
  }

  it('creates a design: consumes a credit, calls GPT Image with the photo and recommends only real catalog products', async () => {
    await giveCredits(customer.id, { generation: 2, edit: 0 });
    const res = await generate(customer, session.id);
    expect(res.statusCode, res.body).toBe(201);
    const { generation, wallet } = res.json();
    expect(generation).toMatchObject({ kind: 'INITIAL', isSimulated: false, style: 'modern' });
    expect(['QUEUED', 'PROCESSING']).toContain(generation.status);
    expect(wallet).toMatchObject({ generationCredits: 1 });
    expect(await prisma.aiCreditTxn.count({ where: { aiGenerationId: generation.id, kind: 'CONSUME', generationDelta: -1 } })).toBe(1);

    await waitForAiQueueIdle();
    const done = await getGeneration(customer, generation.id);
    expect(done).toMatchObject({ status: 'SUCCEEDED', canEdit: true, canConvert: true, labels: { concept: 'AI visual concept - not a construction drawing', estimate: 'Indicative estimate - not a quotation', testMode: null } });
    expect(done.image).toMatchObject({ width: 1536, height: 1152 });
    expect(done.image.url).toContain('/media/p/');
    const media = await prisma.mediaAsset.findUniqueOrThrow({ where: { id: done.image.mediaId } });
    expect(media).toMatchObject({ kind: 'AI_GENERATED', visibility: 'PRIVATE', ownerUserId: customer.id });

    // Image edit request (openai.md §2.3 / §11): model from config, photo attached, aspect-matched size, no input_fidelity.
    const edit = fake.callsOf('images.edit')[0];
    expect(edit?.body).toMatchObject({ model: 'gpt-image-2.6-sunburst', size: '1536x1152', quality: 'high', output_format: 'jpeg', output_compression: 90, n: 1 });
    expect(edit?.body.image).toBeInstanceOf(File);
    expect((edit?.body.image as File).type).toBe('image/jpeg');
    expect(edit?.body).not.toHaveProperty('input_fidelity');
    expect(edit?.body).not.toHaveProperty('complexity');
    expect(edit?.body.safety_identifier).toMatch(/^pw_[0-9a-f]{64}$/);
    expect(String(edit?.body.prompt)).toContain('KEEP EXACTLY AS IN THE PHOTO');
    expect(String(edit?.body.prompt)).toContain('Islamabad, Pakistan');
    expect(String(edit?.body.prompt)).toContain('Lawn grass sod');
    expect(String(edit?.body.prompt)).not.toContain('Test Nursery');
    expect(edit?.options).toMatchObject({ maxRetries: 0, timeout: 240_000 });

    // Recommendation request: strict schema whose enums are the real candidates of the city only.
    const rec = fake.callsOf('responses.create')[0];
    const recBody = rec?.body as Record<string, any>;
    expect(recBody.model).toBe('gpt-6.1-terra');
    expect(recBody.text.format).toMatchObject({ type: 'json_schema', name: 'garden_recommendations', strict: true });
    expect(recBody.input[1].content[1]).toMatchObject({ type: 'input_image', detail: 'low' });
    const context = JSON.parse(recBody.input[1].content[0].text);
    const offeredNames = [...context.candidates.plants, ...context.candidates.materials].map((c: { name: string }) => c.name);
    expect(offeredNames).toEqual(expect.arrayContaining(['Lawn grass sod', 'Desi rose plant', 'Interlocking paver 60 mm', 'Solar stake light', 'Three-tier fountain']));
    expect(offeredNames).not.toContain('Lahore palm');
    expect(offeredNames).not.toContain('Hidden rose');
    expect(context.rateCards).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'paver_installation', ratePkr: 45 })]));
    expect(JSON.stringify(context)).not.toContain(customer.id);

    // Hallucinated refs (M99, P77) and the invented category were dropped; the non-catalog plant is labelled.
    const recs = done.recommendations;
    const materialIds = recs.materials.map((m: { productId: string }) => m.productId);
    expect(materialIds).toEqual(expect.arrayContaining([catalog.grass.id, catalog.pavers.id, catalog.light.id, catalog.fountain.id]));
    expect(materialIds).toHaveLength(4);
    expect(recs.plants.map((p: { productId: string | null }) => p.productId)).toEqual([catalog.rose.id, null, null]);
    expect(recs.plants.find((p: { name: string }) => p.name === 'Jasmine (motia)')).toMatchObject({ available: false, price: null, availabilityLabel: 'Not available on Poday Wala yet' });
    expect(recs.materials[0].product).toMatchObject({ id: expect.any(String), price: expect.any(Number) });
    expect(recs.droppedSuggestions).toBe(3);
    expect(recs.tasks.map((t: { categorySlug: string }) => t.categorySlug)).toEqual(['plants-soft-landscaping', 'pavers-hard-landscaping']);

    // Deterministic indicative estimate from the customer's 40 × 25 ft (= 1,000 sq ft) and real prices/rates.
    const estimate = done.estimate;
    expect(estimate).toMatchObject({ label: 'Indicative estimate - not a quotation', currency: 'PKR', areaSqft: 1000, areaSource: 'LENGTH_X_WIDTH', status: 'PARTIAL' });
    const line = (name: string) => estimate.lines.find((l: { description: string }) => l.description === name);
    expect(line('Interlocking paver 60 mm')).toMatchObject({ quantity: 210, unitPrice: 85, total: 17_850 }); // 200 sq ft + 5% = 210
    expect(line('Paver installation')).toMatchObject({ type: 'LABOUR', total: 15_000 }); // minimum charge
    expect(line('Three-tier fountain')).toMatchObject({ quantity: 1, total: 38_000 });
    expect(estimate.missing.map((m: { item: string }) => m.item)).toEqual(expect.arrayContaining(['Delivery charges']));
    expect(estimate.total).toBe(estimate.subtotals.materials + estimate.subtotals.labour + estimate.subtotals.transport);

    // Cost accounting: one AiRequest per OpenAI call, priced from usage.
    const requests = await prisma.aiRequest.findMany({ where: { generationId: generation.id }, orderBy: { createdAt: 'asc' } });
    expect(requests.map((r) => [r.operation, r.status])).toEqual([
      ['IMAGE_EDIT', 'SUCCEEDED'],
      ['RECOMMENDATION', 'SUCCEEDED'],
    ]);
    expect(requests[0]).toMatchObject({ model: 'gpt-image-2.6-sunburst', costUsdMicros: SAMPLE_IMAGE_COST_MICROS, costPkr: 19, providerRequestId: expect.stringMatching(/^req_img_/) });
    expect(requests[1]).toMatchObject({ costUsdMicros: SAMPLE_TEXT_COST_MICROS });
    expect(requests[0]?.id).toBe(edit?.options?.headers?.['X-Client-Request-Id']);
  });

  it('402 without credits; 409 for a second INITIAL or a VARIATION before any concept', async () => {
    const none = await generate(customer, session.id);
    expect(none.statusCode).toBe(402);
    expect(none.json().error).toMatchObject({ code: 'INSUFFICIENT_CREDITS', details: { creditType: 'generation', available: 0 } });
    await giveCredits(customer.id, { generation: 3 });
    const variation = await generate(customer, session.id, { kind: 'VARIATION' });
    expect(variation.statusCode).toBe(409);
    expect(variation.json().error.details.reason).toBe('NO_CONCEPT_YET');
    expect((await generate(customer, session.id)).statusCode).toBe(201);
    const second = await generate(customer, session.id);
    expect(second.statusCode).toBe(409);
    expect(second.json().error.details.reason).toBe('INITIAL_EXISTS');
    await waitForAiQueueIdle();
    const okVariation = await generate(customer, session.id, { kind: 'VARIATION', style: 'mughal' });
    expect(okVariation.statusCode).toBe(201);
    expect(okVariation.json().generation).toMatchObject({ kind: 'VARIATION', style: 'mughal', styleLabel: 'Mughal' });
    expect(await walletOf(customer.id)).toMatchObject({ generationCredits: 1 });
    const other = await createUser();
    expect((await generate(other, session.id)).statusCode).toBe(404);
  });

  it('a provider failure fails the generation, refunds the credit and records each attempt', async () => {
    await giveCredits(customer.id, { generation: 1 });
    fake.imageErrors = [await apiError(500, { message: 'server error' }), await apiError(500, { message: 'server error again' })];
    const res = await generate(customer, session.id);
    expect(res.statusCode).toBe(201);
    expect(await walletOf(customer.id)).toMatchObject({ generationCredits: 0 });
    await waitForAiQueueIdle();
    const done = await getGeneration(customer, res.json().generation.id);
    expect(done).toMatchObject({ status: 'FAILED', errorCode: 'PROVIDER_ERROR', image: null, canEdit: false });
    expect(done.error).toMatch(/try again/i);
    expect(await walletOf(customer.id)).toMatchObject({ generationCredits: 1 });
    expect(await prisma.aiCreditTxn.count({ where: { aiGenerationId: done.id, kind: 'REFUND', generationDelta: 1 } })).toBe(1);
    const requests = await prisma.aiRequest.findMany({ where: { generationId: done.id } });
    expect(requests.map((r) => [r.operation, r.status, r.errorCode])).toEqual([
      ['IMAGE_EDIT', 'FAILED', 'PROVIDER_ERROR'],
      ['IMAGE_EDIT', 'FAILED', 'PROVIDER_ERROR'],
    ]);
    expect(fake.callsOf('images.edit')).toHaveLength(2);
    expect(await prisma.notification.count({ where: { userId: customer.id, type: 'AI_DESIGN_FAILED' } })).toBe(1);
  });

  it('a moderation block from the image API is not retried; credit refunded with a friendly message', async () => {
    await giveCredits(customer.id, { generation: 1 });
    fake.imageErrors = [await apiError(400, { message: 'blocked', code: 'moderation_blocked', type: 'image_generation_user_error' })];
    const res = await generate(customer, session.id);
    await waitForAiQueueIdle();
    const done = await getGeneration(customer, res.json().generation.id);
    expect(done).toMatchObject({ status: 'FAILED', errorCode: 'CONTENT_BLOCKED' });
    expect(done.error).toMatch(/another photo or different wording/);
    expect(fake.callsOf('images.edit')).toHaveLength(1);
    expect(await walletOf(customer.id)).toMatchObject({ generationCredits: 1 });
  });

  it('malformed structured output fails the generation, refunds the credit and discards the image', async () => {
    await giveCredits(customer.id, { generation: 1 });
    fake.recommendation = () => '{"description": "cut off';
    const res = await generate(customer, session.id);
    await waitForAiQueueIdle();
    const done = await getGeneration(customer, res.json().generation.id);
    expect(done).toMatchObject({ status: 'FAILED', errorCode: 'MALFORMED_OUTPUT', image: null });
    expect(fake.callsOf('responses.create')).toHaveLength(2);
    expect(await walletOf(customer.id)).toMatchObject({ generationCredits: 1 });
    expect(await prisma.mediaAsset.count({ where: { kind: 'AI_GENERATED' } })).toBe(0);
    const recs = await prisma.aiRequest.findMany({ where: { generationId: done.id, operation: 'RECOMMENDATION' } });
    expect(recs.every((r) => r.status === 'FAILED' && r.errorCode === 'MALFORMED_OUTPUT' && r.costUsdMicros === SAMPLE_TEXT_COST_MICROS)).toBe(true);

    fake.recommendation = () => ({ description: 'x', zones: 'not-an-array', materials: [], plants: [], tasks: [], careTips: [] });
    await giveCredits(customer.id, { generation: 0 });
    const second = await createReadySession(customer);
    const res2 = await generate(customer, second.id);
    await waitForAiQueueIdle();
    expect((await getGeneration(customer, res2.json().generation.id)).errorCode).toBe('MALFORMED_OUTPUT');
  });

  it('enforces the daily limit, the 2-in-progress cap and the global daily budget', async () => {
    await giveCredits(customer.id, { generation: 10 });
    await setSetting('ai.dailyGenerationLimitPerUser', 1, null);
    expect((await generate(customer, session.id)).statusCode).toBe(201);
    await waitForAiQueueIdle();
    const limited = await generate(customer, session.id, { kind: 'VARIATION' });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('AI_DAILY_LIMIT_REACHED');
    expect(limited.headers['retry-after']).toBeDefined();
    await setSetting('ai.dailyGenerationLimitPerUser', 20, null);

    const s2 = await createReadySession(customer);
    const s3 = await createReadySession(customer);
    for (const s of [s2, s3]) await prisma.aiGeneration.create({ data: { sessionId: s.id, kind: 'INITIAL', prompt: 'p', model: 'm', status: 'QUEUED' } });
    const busy = await generate(customer, session.id, { kind: 'VARIATION' });
    expect(busy.statusCode).toBe(429);
    expect(busy.json().error.code).toBe('AI_TOO_MANY_IN_PROGRESS');
    await prisma.aiGeneration.updateMany({ where: { status: 'QUEUED' }, data: { status: 'FAILED' } });

    await prisma.aiRequest.create({ data: { userId: customer.id, operation: 'IMAGE_EDIT', model: 'gpt-image-2.6-sunburst', endpoint: '/v1/images/edits', status: 'SUCCEEDED', costUsdMicros: 50_000_000 } });
    const budget = await generate(customer, session.id, { kind: 'VARIATION' });
    expect(budget.statusCode).toBe(503);
    expect(budget.json().error.code).toBe('AI_BUDGET_EXHAUSTED');
    expect(await walletOf(customer.id)).toMatchObject({ generationCredits: 9 });
  });

  it('edits: moderation rejects off-topic text without using a credit; edit = parent design + original photo', async () => {
    const initialId = await succeededInitial();
    fake.moderationFlagged = true;
    const rejected = await app.inject({ method: 'POST', url: `/api/v1/ai/generations/${initialId}/edit`, headers: await authHeaders(customer), payload: { instruction: 'something hateful' } });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error.details.reason).toBe('AI_CONTENT_BLOCKED');
    expect(await walletOf(customer.id)).toMatchObject({ editCredits: 1 });

    fake.moderationFlagged = false;
    const callsBefore = fake.callsOf('images.edit').length;
    const res = await app.inject({ method: 'POST', url: `/api/v1/ai/generations/${initialId}/edit`, headers: await authHeaders(customer), payload: { instruction: 'Make the path wider and add roses' } });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().generation).toMatchObject({ kind: 'EDIT', parentGenerationId: initialId, instruction: 'Make the path wider and add roses' });
    expect(res.json().wallet).toMatchObject({ editCredits: 0 });
    await waitForAiQueueIdle();
    const edited = await getGeneration(customer, res.json().generation.id);
    expect(edited.status).toBe('SUCCEEDED');

    const call = fake.callsOf('images.edit')[callsBefore];
    const images = call?.body.image as File[];
    expect(Array.isArray(images)).toBe(true);
    expect(images.map((f) => f.name)).toEqual(['design.jpg', 'original-photo.jpg']);
    expect(call?.body.complexity).toBe('medium');
    expect(String(call?.body.prompt)).toContain('Make the path wider and add roses');
    expect(String(call?.body.prompt)).toContain('The second image is the original photo');
    const moderation = fake.callsOf('moderations.create').at(-1);
    expect(moderation?.body.input).toEqual([{ type: 'text', text: 'Make the path wider and add roses' }]);

    const none = await app.inject({ method: 'POST', url: `/api/v1/ai/generations/${initialId}/edit`, headers: await authHeaders(customer), payload: { instruction: 'Add a bench' } });
    expect(none.statusCode).toBe(402);
    expect(none.json().error.details.creditType).toBe('edit');
    const tooShort = await app.inject({ method: 'POST', url: `/api/v1/ai/generations/${initialId}/edit`, headers: await authHeaders(customer), payload: { instruction: 'ab' } });
    expect(tooShort.statusCode).toBe(400);
  });

  it('save / unsave and the saved designs list', async () => {
    const id = await succeededInitial();
    const saved = await app.inject({ method: 'POST', url: `/api/v1/ai/generations/${id}/save`, headers: await authHeaders(customer), payload: {} });
    expect(saved.json()).toMatchObject({ isSaved: true, savedAt: expect.any(String) });
    const list = (await app.inject({ method: 'GET', url: '/api/v1/ai/designs', headers: await authHeaders(customer) })).json();
    expect(list).toMatchObject({ total: 1, items: [{ generationId: id, sessionId: session.id, styleLabel: 'Modern', spaceTypeLabel: 'Backyard', city: { name: 'Islamabad' }, estimateTotal: expect.any(Number) }] });
    const unsaved = await app.inject({ method: 'POST', url: `/api/v1/ai/generations/${id}/save`, headers: await authHeaders(customer), payload: { saved: false } });
    expect(unsaved.json().isSaved).toBe(false);
    expect((await app.inject({ method: 'GET', url: '/api/v1/ai/designs', headers: await authHeaders(customer) })).json().total).toBe(0);
    const other = await createUser();
    expect((await app.inject({ method: 'POST', url: `/api/v1/ai/generations/${id}/save`, headers: await authHeaders(other), payload: {} })).statusCode).toBe(404);
  });

  it('convert-to-project creates one DRAFT AI_DESIGN project with photos, categories, estimate and materials', async () => {
    const id = await succeededInitial();
    const res = await app.inject({ method: 'POST', url: `/api/v1/ai/generations/${id}/convert-to-project`, headers: await authHeaders(customer) });
    expect(res.statusCode, res.body).toBe(201);
    const { projectId, route, created } = res.json();
    expect(created).toBe(true);
    expect(route).toBe(`/request/new?projectId=${projectId}`);
    const project = await prisma.project.findUniqueOrThrow({ where: { id: projectId }, include: { photos: true, categories: { include: { category: true } } } });
    expect(project).toMatchObject({ status: 'DRAFT', source: 'AI_DESIGN', aiDesignId: id, customerId: customer.id, cityId: session.cityId, areaSqft: 1000, title: 'Modern backyard makeover' });
    expect(project.dimensions).toEqual({ lengthFt: 40, widthFt: 25 });
    expect(project.photos.map((p) => p.kind).sort()).toEqual(['AI_DESIGN', 'AI_ORIGINAL']);
    const generation = await prisma.aiGeneration.findUniqueOrThrow({ where: { id } });
    expect(project.photos.find((p) => p.kind === 'AI_DESIGN')?.mediaId).toBe(generation.resultMediaId);
    expect(project.photos.find((p) => p.kind === 'AI_ORIGINAL')?.mediaId).toBe(session.originalMediaId);
    expect(project.categories.map((c) => c.category.slug).sort()).toEqual(expect.arrayContaining(['pavers-hard-landscaping', 'plants-soft-landscaping']));
    expect(project.indicativeEstimate).toMatchObject({ label: 'Indicative estimate - not a quotation', areaSqft: 1000 });
    expect((project.materialsList as { items: unknown[] }).items.length).toBeGreaterThan(0);
    expect(project.description).toContain('AI visual concept - not a construction drawing');
    expect((await prisma.aiDesignSession.findUniqueOrThrow({ where: { id: session.id } })).projectId).toBe(projectId);

    const again = await app.inject({ method: 'POST', url: `/api/v1/ai/generations/${id}/convert-to-project`, headers: await authHeaders(customer) });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ projectId, created: false });
    expect(await prisma.project.count({ where: { aiDesignId: id } })).toBe(1);
    expect((await getGeneration(customer, id)).projectId).toBe(projectId);

    // Deleting the session keeps the photos the project uses.
    const deleted = await app.inject({ method: 'DELETE', url: `/api/v1/ai/sessions/${session.id}`, headers: await authHeaders(customer) });
    expect(deleted.json()).toMatchObject({ deleted: true, deletedImages: 0, keptImages: 2 });
    expect(await prisma.projectPhoto.count({ where: { projectId } })).toBe(2);
  });

  it('recovery fails + refunds work whose worker died and re-queues unclaimed work', async () => {
    await giveCredits(customer.id, { generation: 1 });
    const stale = await prisma.aiGeneration.create({
      data: { sessionId: session.id, kind: 'INITIAL', prompt: 'p', model: 'gpt-image-2.6-sunburst', status: 'PROCESSING', startedAt: new Date(Date.now() - 10 * 60_000), heartbeatAt: new Date(Date.now() - 10 * 60_000) },
    });
    await prisma.aiCreditWallet.update({ where: { userId: customer.id }, data: { generationCredits: { decrement: 1 } } });
    await prisma.aiCreditTxn.create({ data: { userId: customer.id, kind: 'CONSUME', generationDelta: -1, aiGenerationId: stale.id } });
    const fresh = await prisma.aiGeneration.create({ data: { sessionId: session.id, kind: 'VARIATION', prompt: 'p', model: 'gpt-image-2.6-sunburst', status: 'PROCESSING', startedAt: new Date(), heartbeatAt: new Date() } });
    const unclaimed = await prisma.aiGeneration.create({ data: { sessionId: session.id, kind: 'VARIATION', prompt: 'p', model: 'gpt-image-2.6-sunburst', status: 'QUEUED', createdAt: new Date(Date.now() - 60_000) } });

    const report = await recoverStaleAiWork();
    expect(report).toMatchObject({ failedGenerations: 1, requeuedGenerations: 1 });
    expect(await prisma.aiGeneration.findUniqueOrThrow({ where: { id: stale.id } })).toMatchObject({ status: 'FAILED', errorCode: 'STALE' });
    expect((await prisma.aiGeneration.findUniqueOrThrow({ where: { id: fresh.id } })).status).toBe('PROCESSING');
    expect(await walletOf(customer.id)).toMatchObject({ generationCredits: 1 });
    expect(await recoverStaleAiWork()).toMatchObject({ failedGenerations: 0 });
    await waitForAiQueueIdle();
    expect((await prisma.aiGeneration.findUniqueOrThrow({ where: { id: unclaimed.id } })).status).toBe('SUCCEEDED');
  });

  it('dev simulator: watermarked TEST MODE image, deterministic real-catalog recommendations, cost 0', async () => {
    useSimulatorMode();
    await giveCredits(customer.id, { generation: 1 });
    const res = await generate(customer, session.id);
    expect(res.json().generation.isSimulated).toBe(true);
    await waitForAiQueueIdle();
    const done = await getGeneration(customer, res.json().generation.id);
    expect(done).toMatchObject({ status: 'SUCCEEDED', isSimulated: true, labels: { testMode: 'TEST MODE - simulated design (no real AI was used)' } });
    expect(done.description).toContain('TEST MODE');
    const productIds = new Set([catalog.grass.id, catalog.rose.id, catalog.pavers.id, catalog.light.id, catalog.fountain.id]);
    for (const m of done.recommendations.materials) expect(productIds.has(m.productId)).toBe(true);
    const requests = await prisma.aiRequest.findMany({ where: { generationId: done.id } });
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((r) => r.costUsdMicros === 0 && r.model === 'poday-wala-simulator')).toBe(true);
    expect(fake.calls).toHaveLength(0);
  });
});
