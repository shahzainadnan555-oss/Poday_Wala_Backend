/**
 * Background pipeline of the AI Garden Designer - OWNER: AI.
 *
 * Analysis job (session ANALYZING → READY | FAILED):
 *   claim (heartbeatAt) → moderation of photo + notes (free) → vision analysis (strict JSON) → usable? → READY.
 * Generation job (QUEUED → PROCESSING → SUCCEEDED | FAILED):
 *   claim → GPT Image edit (INITIAL/VARIATION: the photo; EDIT: previous design + original photo as
 *   reference) → stored as AI_GENERATED PRIVATE media (sharp re-encode) → recommendation call with REAL
 *   catalog candidates (unknown refs dropped) → deterministic indicative estimate → SUCCEEDED.
 *   Any failure → FAILED with a friendly message + credit REFUND (AiRequest rows record the failed calls).
 * Recovery (on boot, a delayed second pass and every minute as a job): PROCESSING rows whose heartbeat is
 * older than {@link STALE_AFTER_MS} are failed and refunded; rows that were never claimed are re-queued (or
 * failed and refunded after an hour). Claims are conditional updates, so a row is processed at most once
 * even with several API instances.
 */
import { prisma, type AiGenKind } from '../../lib/db';
import { logger } from '../../lib/logger';
import { getSetting } from '../../lib/settings';
import { deleteMedia, readMediaBuffer, saveUpload } from '../media/service';
import { notify } from '../notifications/service';
import { AI_UNAVAILABLE_MESSAGE, getAiConfig, imageModelCapabilities } from './config';
import { loadCatalogCandidates, loadRateCards, loadServiceCandidates, type CandidateProduct, type RateCardInfo } from './catalog';
import { refundGenerationCredit } from './credits';
import { getAiEngine } from './engine';
import { buildMaterialsList, computeIndicativeEstimate, type MaterialsList } from './estimate';
import { chooseImageSize, orientedDimensions, prepareVisionInput } from './images';
import { AiCallError } from './openai-client';
import {
  CATEGORY_SLUGS,
  GRASS_OPTIONS,
  LIGHTING_OPTIONS,
  MAINTENANCE_OPTIONS,
  PAVING_OPTIONS,
  PLANT_PREFERENCES,
  SPACE_TYPES,
  STYLES,
  TILE_OPTIONS,
  WATER_FEATURE_OPTIONS,
  optionLabel,
  type CategorySlug,
  type Zone,
} from './options';
import { aiQueue, type AiJob } from './queue';
import { designDetailsSchema, type DesignDetails } from './schemas';
import { GardenAnalysisSchema, type GardenAnalysis, type UnusableReason } from './structured';
import { BUDGET_MESSAGE, isGlobalBudgetExhausted } from './usage';
import { errorMessageOf, sanitizeCustomerText } from './util';

/** Heartbeat interval of running jobs. */
export const HEARTBEAT_MS = 20_000;
/** A PROCESSING row without a heartbeat for this long is considered dead. */
export const STALE_AFTER_MS = 2 * 60_000;
/** Unclaimed rows older than this are re-queued by recovery. */
const REQUEUE_AFTER_MS = 30_000;
/** Unclaimed rows older than this are failed (and refunded). */
const GIVE_UP_AFTER_MS = 60 * 60_000;

// ---------------------------------------------------------------------------------------------------
// Failure messages (user-safe)
// ---------------------------------------------------------------------------------------------------

const GENERIC_RETRY = 'Something went wrong while creating your design. Please try again.';

/** Friendly message for a failure code. */
export function failureMessage(code: string): string {
  switch (code) {
    case 'CONTENT_BLOCKED':
      return "We couldn't create a design from this photo or request. Please try another photo or different wording.";
    case 'REFUSED':
      return "We couldn't create a design from this photo or request. Please try another photo or different wording.";
    case 'PROVIDER_NOT_CONFIGURED':
      return AI_UNAVAILABLE_MESSAGE;
    case 'PROVIDER_QUOTA':
      return 'The AI Garden Designer is temporarily unavailable. Please try again later.';
    case 'PROVIDER_BUSY':
      return 'The AI Garden Designer is busy right now. Please try again in a few minutes.';
    case 'BUDGET_EXHAUSTED':
      return BUDGET_MESSAGE;
    case 'STALE':
      return 'Creating your design took too long and was stopped. Please try again.';
    default:
      return GENERIC_RETRY;
  }
}

const UNUSABLE_MESSAGES: Record<UnusableReason, string> = {
  NOT_OUTDOOR: "This photo doesn't seem to show an outdoor space. Please upload a photo of your garden, yard, rooftop or patio.",
  TOO_DARK: 'This photo is too dark. Please take a new one in daylight.',
  TOO_BLURRY: 'This photo is too blurry. Please take a sharper one.',
  NO_GROUND_VISIBLE: "We can't see enough of the ground. Please take a wider photo of the space.",
  PEOPLE_PROMINENT: 'Please upload a photo of the space without people in it.',
  INAPPROPRIATE: "We can't use this photo. Please upload a photo of your outdoor space.",
  OTHER: "We couldn't use this photo for a design. Please try another photo.",
};

/** Session failure codes the customer can retry with the same photo. */
export const RETRYABLE_SESSION_CODES: ReadonlySet<string> = new Set([
  'PROVIDER_ERROR',
  'PROVIDER_BUSY',
  'PROVIDER_QUOTA',
  'PROVIDER_NOT_CONFIGURED',
  'PROVIDER_REJECTED',
  'TIMEOUT',
  'MALFORMED_OUTPUT',
  'INCOMPLETE',
  'INVALID_IMAGE',
  'BUDGET_EXHAUSTED',
  'STALE',
  'INTERNAL',
]);

// ---------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------

/** Parses stored session details (validated on input; re-validated defensively). */
export function parseStoredDetails(value: unknown): DesignDetails {
  return designDetailsSchema.parse(value);
}

/** Parses a stored analysis (null when absent or unreadable). */
export function parseStoredAnalysis(value: unknown): GardenAnalysis | null {
  if (!value) return null;
  const parsed = GardenAnalysisSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function startHeartbeat(beat: () => Promise<unknown>): NodeJS.Timeout {
  const timer = setInterval(() => {
    beat().catch((error: unknown) => logger.warn({ err: error }, 'AI heartbeat failed'));
  }, HEARTBEAT_MS);
  timer.unref();
  return timer;
}

function briefLabels(details: DesignDetails) {
  return {
    spaceType: optionLabel(SPACE_TYPES, details.spaceType),
    style: optionLabel(STYLES, details.style),
    grass: optionLabel(GRASS_OPTIONS, details.grass),
    paving: optionLabel(PAVING_OPTIONS, details.paving),
    tiles: optionLabel(TILE_OPTIONS, details.tiles),
    lighting: optionLabel(LIGHTING_OPTIONS, details.lighting),
    waterFeatures: optionLabel(WATER_FEATURE_OPTIONS, details.waterFeatures),
    maintenance: optionLabel(MAINTENANCE_OPTIONS, details.maintenance),
    plantPreferences: details.plantPreferences.map((p) => optionLabel(PLANT_PREFERENCES, p)),
  };
}

/** JSON context of the vision analysis (no personal data). */
export function analysisContext(details: DesignDetails, cityName: string): Record<string, unknown> {
  const { lengthFt, widthFt } = details.dimensions;
  return {
    country: 'Pakistan',
    city: cityName,
    customerAnswers: {
      ...briefLabels(details),
      dimensionsFt: lengthFt && widthFt ? { length: lengthFt, width: widthFt } : null,
      totalAreaSqft: details.totalAreaSqft ?? null,
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// Queue wiring
// ---------------------------------------------------------------------------------------------------

async function runJob(job: AiJob): Promise<void> {
  if (job.kind === 'analysis') await runAnalysisJob(job.sessionId);
  else await runGenerationJob(job.generationId);
}

aiQueue.configure(runJob, getAiConfig().maxConcurrentJobs);

/** Queues the photo analysis of a session. */
export function enqueueAnalysis(sessionId: string): void {
  aiQueue.enqueue({ kind: 'analysis', sessionId });
}

/** Queues a generation. */
export function enqueueGeneration(generationId: string): void {
  aiQueue.enqueue({ kind: 'generation', generationId });
}

/** Resolves when the in-process queue is idle (tests). */
export function waitForAiQueueIdle(): Promise<void> {
  return aiQueue.onIdle();
}

// ---------------------------------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------------------------------

/** Marks a session FAILED (only while it is ANALYZING). */
export async function failSession(sessionId: string, code: string, message?: string): Promise<boolean> {
  const updated = await prisma.aiDesignSession.updateMany({
    where: { id: sessionId, status: 'ANALYZING' },
    data: { status: 'FAILED', errorCode: code, error: message ?? failureMessage(code), heartbeatAt: null },
  });
  return updated.count > 0;
}

/** Runs the analysis of one session (claimed at most once). */
export async function runAnalysisJob(sessionId: string): Promise<void> {
  const claimed = await prisma.aiDesignSession.updateMany({ where: { id: sessionId, status: 'ANALYZING', heartbeatAt: null }, data: { heartbeatAt: new Date() } });
  if (claimed.count === 0) return;
  const heartbeat = startHeartbeat(() => prisma.aiDesignSession.updateMany({ where: { id: sessionId, status: 'ANALYZING' }, data: { heartbeatAt: new Date() } }));
  try {
    const session = await prisma.aiDesignSession.findUnique({ where: { id: sessionId }, include: { originalMedia: true, city: { select: { name: true } } } });
    if (!session) return;
    const config = getAiConfig();
    if (config.mode === 'disabled') {
      await failSession(sessionId, 'PROVIDER_NOT_CONFIGURED');
      return;
    }
    if (await isGlobalBudgetExhausted()) {
      await failSession(sessionId, 'BUDGET_EXHAUSTED');
      return;
    }
    const engine = getAiEngine(config);
    const details = parseStoredDetails(session.details);
    const cityName = session.city?.name ?? 'Pakistan';
    const photo = await readMediaBuffer(session.originalMedia);
    const visionJpeg = await prepareVisionInput(photo);
    const ctx = { userId: session.userId, sessionId: session.id, generationId: null };

    const moderation = await engine.moderate({ ...ctx, text: sanitizeCustomerText(details.notes, 500), imageJpeg: visionJpeg });
    if (moderation.flagged) {
      logger.info({ sessionId, categories: moderation.categories }, 'AI session blocked by moderation');
      await failSession(sessionId, 'CONTENT_BLOCKED', "We can't use this photo or text. Please upload a photo of your outdoor space without people, and keep your notes about the garden.");
      return;
    }

    const analysis = await engine.analyze({ ...ctx, photoJpeg: visionJpeg, context: analysisContext(details, cityName), details, cityName });
    if (!analysis.usable || analysis.peopleVisible === 'PROMINENT') {
      const reason: UnusableReason = analysis.usable ? 'PEOPLE_PROMINENT' : (analysis.unusableReason ?? 'OTHER');
      await prisma.aiDesignSession.updateMany({
        where: { id: sessionId, status: 'ANALYZING' },
        data: { status: 'FAILED', errorCode: 'PHOTO_NOT_USABLE', error: UNUSABLE_MESSAGES[reason], analysis, isSimulated: engine.simulated, heartbeatAt: null },
      });
      return;
    }
    await prisma.aiDesignSession.updateMany({
      where: { id: sessionId, status: 'ANALYZING' },
      data: { status: 'READY', analysis, isSimulated: engine.simulated, error: null, errorCode: null, heartbeatAt: null },
    });
  } catch (error) {
    const code = error instanceof AiCallError ? error.code : 'INTERNAL';
    if (!(error instanceof AiCallError)) logger.error({ err: error, sessionId }, 'AI analysis job failed');
    await failSession(sessionId, code).catch((err: unknown) => logger.error({ err, sessionId }, 'Could not mark AI session failed'));
  } finally {
    clearInterval(heartbeat);
  }
}

// ---------------------------------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------------------------------

/** Stored as AiGeneration.recommendations. */
export interface StoredRecommendations {
  version: 1;
  source: 'OPENAI' | 'SIMULATOR';
  zones: Array<{ zone: Zone; sharePercent: number; note: string }>;
  materials: Array<{ productId: string; name: string; zone: Zone; reason: string; categorySlug: string; unitLabel: string; price: number; supplierName: string; isSample: boolean }>;
  plants: Array<{ productId: string | null; name: string; placement: string; reason: string; price: number | null; unitLabel: string | null; supplierName: string | null; isSample: boolean }>;
  tasks: Array<{ categorySlug: CategorySlug; serviceId: string | null; serviceName: string | null; title: string; description: string }>;
  careTips: string[];
  droppedSuggestions: number;
  candidateCount: number;
  materialsList: MaterialsList;
}

/** Marks a generation FAILED (unless already final) and returns its credit. Idempotent. */
export async function failGeneration(generationId: string, code: string, message?: string): Promise<{ failed: boolean; refunded: boolean }> {
  const result = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ status: string }>>`SELECT "status"::text AS "status" FROM "AiGeneration" WHERE "id" = ${generationId}::uuid FOR UPDATE`;
    const status = rows[0]?.status;
    if (!status || status === 'SUCCEEDED' || status === 'FAILED') return { failed: false, refunded: false };
    await tx.aiGeneration.update({
      where: { id: generationId },
      data: { status: 'FAILED', errorCode: code, error: message ?? failureMessage(code), completedAt: new Date(), heartbeatAt: null },
    });
    const refunded = await refundGenerationCredit(tx, generationId, code);
    return { failed: true, refunded };
  });
  if (result.failed) {
    const row = await prisma.aiGeneration.findUnique({ where: { id: generationId }, select: { sessionId: true, session: { select: { userId: true } } } });
    if (row) {
      await notify({
        userId: row.session.userId,
        type: 'AI_DESIGN_FAILED',
        title: "We couldn't create your design",
        body: `${message ?? failureMessage(code)}${result.refunded ? ' Your credit has been returned.' : ''}`,
        data: { route: `/design/${row.sessionId}`, sessionId: row.sessionId, generationId },
        category: 'AI',
      });
    }
  }
  return result;
}

const KIND_LABEL: Record<AiGenKind, string> = { INITIAL: 'Design concept', VARIATION: 'Design variation', EDIT: 'Edited design' };

/** Runs one generation (claimed at most once). */
export async function runGenerationJob(generationId: string): Promise<void> {
  const now = new Date();
  const claimed = await prisma.aiGeneration.updateMany({ where: { id: generationId, status: 'QUEUED' }, data: { status: 'PROCESSING', startedAt: now, heartbeatAt: now } });
  if (claimed.count === 0) return;
  const heartbeat = startHeartbeat(() => prisma.aiGeneration.updateMany({ where: { id: generationId, status: 'PROCESSING' }, data: { heartbeatAt: new Date() } }));
  let savedMediaId: string | null = null;
  try {
    const generation = await prisma.aiGeneration.findUnique({
      where: { id: generationId },
      include: {
        session: { include: { originalMedia: true, city: { select: { id: true, name: true } } } },
        parentGeneration: { include: { resultMedia: true } },
      },
    });
    if (!generation) return;
    const config = getAiConfig();
    if (config.mode === 'disabled') throw new AiCallError('PROVIDER_NOT_CONFIGURED', 'AI is not configured');
    if (await isGlobalBudgetExhausted()) throw new AiCallError('BUDGET_EXHAUSTED', 'The daily AI budget was reached');
    const engine = getAiEngine(config);
    const session = generation.session;
    const details = parseStoredDetails(session.details);
    const analysis = parseStoredAnalysis(session.analysis);
    const cityName = session.city?.name ?? 'Pakistan';
    const cityId = session.cityId;
    const styleLabel = optionLabel(STYLES, generation.style ?? details.style);
    const spaceLabel = optionLabel(SPACE_TYPES, details.spaceType);
    const ctx = { userId: session.userId, sessionId: session.id, generationId: generation.id };

    // 1. Image.
    const original = await readMediaBuffer(session.originalMedia);
    const dims = await orientedDimensions(original);
    const size = chooseImageSize(dims.width, dims.height, config.imageSize, engine.simulated || imageModelCapabilities(config.imageModel).customSizes);
    let primary = original;
    let reference: Buffer | null = null;
    if (generation.kind === 'EDIT') {
      const parentMedia = generation.parentGeneration?.resultMedia;
      if (!parentMedia) throw new Error('The design being edited has no image');
      primary = await readMediaBuffer(parentMedia);
      reference = original;
    }
    const rendered = await engine.render({
      ...ctx,
      kind: generation.kind,
      prompt: generation.prompt,
      size,
      primary,
      reference,
      caption: `${KIND_LABEL[generation.kind]} · ${styleLabel} · ${spaceLabel} · ${cityName}`,
    });
    const media = await saveUpload({ ownerUserId: session.userId, kind: 'AI_GENERATED', visibility: 'PRIVATE', buffer: rendered.buffer });
    savedMediaId = media.id;

    // 2. Recommendations from REAL catalog candidates.
    const [candidates, services] = cityId
      ? await Promise.all([loadCatalogCandidates(cityId, details), loadServiceCandidates()])
      : [{ plants: [], materials: [], byRef: new Map<string, CandidateProduct>(), byId: new Map<string, CandidateProduct>() }, await loadServiceCandidates()];
    const rateCards = cityId ? await loadRateCards(cityId) : new Map<string, RateCardInfo>();
    const designJpeg = await prepareVisionInput(rendered.buffer, 1024, 80);
    const parsed = await engine.recommend({
      ...ctx,
      designJpeg,
      context: {
        country: 'Pakistan',
        city: cityName,
        designKind: generation.kind,
        editRequest: generation.kind === 'EDIT' ? sanitizeCustomerText(generation.instruction, 500) : null,
        brief: {
          ...briefLabels(details),
          style: styleLabel,
          budgetPkr: details.budgetMin || details.budgetMax ? { min: details.budgetMin ?? null, max: details.budgetMax ?? null } : null,
          gardenAreaSqft: details.totalAreaSqft ?? (details.dimensions.lengthFt && details.dimensions.widthFt ? details.dimensions.lengthFt * details.dimensions.widthFt : null),
        },
        analysis: analysis
          ? {
              summary: analysis.summary,
              structuresToPreserve: analysis.structuresToPreserve.map((s) => `${s.type} (${s.location})`),
              landscapingZones: analysis.landscapingZones.map((z) => ({ zone: z.zone, location: z.location })),
              constraints: analysis.constraints,
              light: analysis.lightAndOrientation?.sunExposure ?? 'UNKNOWN',
            }
          : null,
        categories: CATEGORY_SLUGS,
        candidates: {
          plants: candidates.plants.map((p) => ({ ref: p.ref, name: p.name, type: p.subcategoryName, unit: p.unitLabel, pricePkr: p.price })),
          materials: candidates.materials.map((m) => ({ ref: m.ref, name: m.name, category: m.categorySlug, type: m.subcategoryName, unit: m.unitLabel, pricePkr: m.price })),
          services: services.services.map((s) => ({ ref: s.ref, name: s.name, category: s.categorySlug })),
        },
        // Indicative labour rates in this city (context only - the model never outputs prices).
        rateCards: [...rateCards.values()].map((r) => ({ key: r.key, label: r.label, unit: r.unitLabel, ratePkr: r.rate })),
      },
      refs: { plantRefs: candidates.plants.map((p) => p.ref), materialRefs: candidates.materials.map((m) => m.ref), serviceRefs: services.services.map((s) => s.ref) },
      details,
      plants: candidates.plants,
      materials: candidates.materials,
      services: services.services,
      styleLabel,
      spaceLabel,
    });

    // 3. Map refs → real products (anything unknown was already dropped) and compute the estimate.
    let dropped = parsed.dropped;
    const materials = parsed.materials.flatMap((m) => {
      const product = candidates.byRef.get(m.ref);
      if (!product || product.kind !== 'MATERIAL') {
        dropped += 1;
        return [];
      }
      return [{ product, zone: m.zone, reason: m.reason }];
    });
    const plants = parsed.plants.map((p) => {
      const product = p.ref ? (candidates.byRef.get(p.ref) ?? null) : null;
      if (p.ref && (!product || product.kind !== 'PLANT')) dropped += 1;
      const valid = product && product.kind === 'PLANT' ? product : null;
      return { product: valid, name: valid ? valid.name : p.name, placement: p.placement, reason: p.reason };
    });
    const wastagePercent = await getSetting('estimator.wastagePercent');
    const estimate = computeIndicativeEstimate({ cityName, details, zones: parsed.zones, materials, plants, rateCards, wastagePercent });
    const tasks = parsed.tasks.map((t) => {
      const service = t.serviceRef ? (services.byRef.get(t.serviceRef) ?? null) : null;
      const valid = service && service.categorySlug === t.category ? service : null;
      return { categorySlug: t.category, serviceId: valid?.id ?? null, serviceName: valid?.name ?? null, title: t.title, description: t.description };
    });
    const recommendations: StoredRecommendations = {
      version: 1,
      source: engine.simulated ? 'SIMULATOR' : 'OPENAI',
      zones: parsed.zones,
      materials: materials.map(({ product, zone, reason }) => ({
        productId: product.id,
        name: product.name,
        zone,
        reason,
        categorySlug: product.categorySlug,
        unitLabel: product.unitLabel,
        price: product.price,
        supplierName: product.supplierName,
        isSample: product.isDemo,
      })),
      plants: plants.map((p) => ({
        productId: p.product?.id ?? null,
        name: p.name,
        placement: p.placement,
        reason: p.reason,
        price: p.product?.price ?? null,
        unitLabel: p.product?.unitLabel ?? null,
        supplierName: p.product?.supplierName ?? null,
        isSample: p.product?.isDemo ?? false,
      })),
      tasks,
      careTips: parsed.careTips,
      droppedSuggestions: dropped,
      candidateCount: candidates.plants.length + candidates.materials.length,
      materialsList: buildMaterialsList(materials, plants, estimate),
    };
    if (dropped > 0) logger.info({ generationId, dropped }, 'AI suggestions outside the candidate list were dropped');

    // 4. Complete (only if nobody failed the row meanwhile).
    const completed = await prisma.aiGeneration.updateMany({
      where: { id: generationId, status: 'PROCESSING' },
      data: {
        status: 'SUCCEEDED',
        resultMediaId: media.id,
        description: parsed.description,
        recommendations: recommendations as unknown as object,
        estimate: estimate as unknown as object,
        model: engine.imageModel,
        isSimulated: engine.simulated,
        error: null,
        errorCode: null,
        completedAt: new Date(),
        heartbeatAt: null,
      },
    });
    if (completed.count === 0) {
      logger.warn({ generationId }, 'AI generation finished after it was stopped - result discarded');
      await deleteMedia(media).catch(() => undefined);
      return;
    }
    savedMediaId = null;
    await notify({
      userId: session.userId,
      type: 'AI_DESIGN_READY',
      title: engine.simulated ? 'Your test design is ready' : 'Your garden design is ready',
      body: `${KIND_LABEL[generation.kind]} (${styleLabel}) is ready to view.${engine.simulated ? ' TEST MODE - simulated design.' : ''}`,
      data: { route: `/design/${session.id}`, sessionId: session.id, generationId },
      category: 'AI',
    });
  } catch (error) {
    if (savedMediaId) {
      const media = await prisma.mediaAsset.findUnique({ where: { id: savedMediaId } }).catch(() => null);
      if (media) await deleteMedia(media).catch(() => undefined);
    }
    const code = error instanceof AiCallError ? error.code : 'INTERNAL';
    if (!(error instanceof AiCallError)) logger.error({ err: error, generationId }, 'AI generation job failed');
    else logger.warn({ generationId, code, message: errorMessageOf(error) }, 'AI generation failed');
    await failGeneration(generationId, code).catch((err: unknown) => logger.error({ err, generationId }, 'Could not mark AI generation failed'));
  } finally {
    clearInterval(heartbeat);
  }
}

// ---------------------------------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------------------------------

/** What a recovery pass did. */
export interface RecoveryReport {
  failedGenerations: number;
  failedSessions: number;
  requeuedGenerations: number;
  requeuedSessions: number;
}

/**
 * Fails (and refunds) work whose worker died and re-queues work that was never claimed. Safe to run on
 * several instances at once (all state changes are conditional).
 */
export async function recoverStaleAiWork(options: { now?: Date; staleAfterMs?: number } = {}): Promise<RecoveryReport> {
  const now = options.now ?? new Date();
  const staleCutoff = new Date(now.getTime() - (options.staleAfterMs ?? STALE_AFTER_MS));
  const requeueCutoff = new Date(now.getTime() - REQUEUE_AFTER_MS);
  const giveUpCutoff = new Date(now.getTime() - GIVE_UP_AFTER_MS);
  const report: RecoveryReport = { failedGenerations: 0, failedSessions: 0, requeuedGenerations: 0, requeuedSessions: 0 };

  const staleGenerations = await prisma.aiGeneration.findMany({
    where: { status: 'PROCESSING', OR: [{ heartbeatAt: { lt: staleCutoff } }, { heartbeatAt: null, startedAt: { lt: staleCutoff } }, { heartbeatAt: null, startedAt: null }] },
    select: { id: true },
    take: 200,
  });
  for (const row of staleGenerations) {
    if (aiQueue.has({ kind: 'generation', generationId: row.id })) continue;
    if ((await failGeneration(row.id, 'STALE')).failed) report.failedGenerations += 1;
  }

  const staleSessions = await prisma.aiDesignSession.findMany({ where: { status: 'ANALYZING', heartbeatAt: { lt: staleCutoff } }, select: { id: true }, take: 200 });
  for (const row of staleSessions) {
    if (aiQueue.has({ kind: 'analysis', sessionId: row.id })) continue;
    if (await failSession(row.id, 'STALE')) report.failedSessions += 1;
  }

  const queued = await prisma.aiGeneration.findMany({ where: { status: 'QUEUED', createdAt: { lt: requeueCutoff } }, select: { id: true, createdAt: true }, orderBy: { createdAt: 'asc' }, take: 200 });
  for (const row of queued) {
    if (row.createdAt < giveUpCutoff) {
      if ((await failGeneration(row.id, 'STALE')).failed) report.failedGenerations += 1;
    } else if (aiQueue.enqueue({ kind: 'generation', generationId: row.id })) {
      report.requeuedGenerations += 1;
    }
  }

  const waiting = await prisma.aiDesignSession.findMany({ where: { status: 'ANALYZING', heartbeatAt: null, updatedAt: { lt: requeueCutoff } }, select: { id: true, updatedAt: true }, take: 200 });
  for (const row of waiting) {
    if (row.updatedAt < giveUpCutoff) {
      if (await failSession(row.id, 'STALE')) report.failedSessions += 1;
    } else if (aiQueue.enqueue({ kind: 'analysis', sessionId: row.id })) {
      report.requeuedSessions += 1;
    }
  }

  if (report.failedGenerations || report.failedSessions || report.requeuedGenerations || report.requeuedSessions) logger.info(report, 'AI work recovered');
  return report;
}
