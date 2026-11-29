/**
 * AI Garden Designer - business logic behind /api/v1/ai (OWNER: AI). Routes: ./routes.ts.
 *
 * Authorization: every function takes the caller's id and only ever reads/writes the caller's own rows
 * (sessions → AiDesignSession.userId, generations through their session, purchases → userId). Other users'
 * ids answer 404 (no existence leak). Money and credits are computed here, never taken from the client.
 */
import type { AuthUser } from '../../lib/auth/guards';
import { prisma, type Prisma } from '../../lib/db';
import { AppError, badRequest, conflict, insufficientCredits, notFound, phoneVerificationRequired, providerError } from '../../lib/errors';
import { paginate, type PageQuery } from '../../lib/http';
import { logger } from '../../lib/logger';
import { withUniqueRef } from '../../lib/refs';
import { getSetting } from '../../lib/settings';
import { assertMediaOwnedBy, deleteMedia, isMediaAttached } from '../media/service';
import { createDraftProject } from '../projects/projects.service';
import { loadCatalogCandidates, promptNamesFromCandidates } from './catalog';
import { assertAiAvailable, getAiConfig } from './config';
import { AI_CONSENT_VERSION } from './consent';
import { grantFreePackage, lockWallet, readWallet, startPaidPurchase } from './credits';
import {
  MAX_IN_PROGRESS_PER_USER,
  loadProductLookup,
  projectsByGeneration,
  recommendationProductIds,
  toAnalysisDTO,
  toConfigDTO,
  toCreditTxnDTO,
  toGenerationDTO,
  toImageDTO,
  toPackageDTO,
  toPurchaseDTO,
  toServiceStatusDTO,
  toSessionSummaryDTO,
  toWalletDTO,
  type AiCreditTxnDTO,
  type AiGenerationDTO,
  type AiPackageDTO,
  type AiPurchaseDTO,
  type AiServiceStatusDTO,
  type AiSessionSummaryDTO,
  type AiWalletDTO,
} from './dto';
import { getAiEngine } from './engine';
import { customerArea, type IndicativeEstimate } from './estimate';
import { AI_LABELS, SPACE_TYPES, STYLES, optionLabel, type CategorySlug } from './options';
import { enqueueAnalysis, enqueueGeneration, failGeneration, parseStoredAnalysis, parseStoredDetails, RETRYABLE_SESSION_CODES, type StoredRecommendations } from './pipeline';
import { buildDesignPrompt, buildEditPrompt } from './prompts';
import type { CreateGenerationInput, CreateSessionInput, DesignDetails } from './schemas';
import { SIMULATOR_MODEL, assertWithinGlobalBudget } from './usage';
import { karachiDayStart, karachiNextDayStart } from './util';

/** Max design sessions a user may start per day (anti-abuse: every session costs a vision analysis). */
const SESSION_LIMIT_SETTING = 'ai.dailySessionLimitPerUser';
const DEFAULT_SESSION_LIMIT = 10;

const designNotFound = () => notFound('We could not find this design.');

async function dailyGenerationLimit(): Promise<number> {
  return getSetting('ai.dailyGenerationLimitPerUser');
}

async function introClaimed(userId: string): Promise<boolean> {
  return (await prisma.aiPurchase.count({ where: { userId, status: 'COMPLETED', price: 0 } })) > 0;
}

async function walletDTO(userId: string): Promise<AiWalletDTO> {
  const [wallet, claimed] = await Promise.all([readWallet(userId), introClaimed(userId)]);
  return toWalletDTO(wallet, claimed);
}

// ---------------------------------------------------------------------------------------------------
// Config, packages, wallet, purchases
// ---------------------------------------------------------------------------------------------------

/** GET /config - service status, labels, limits, consent text and option lists (public). */
export async function getConfigView() {
  return toConfigDTO(await dailyGenerationLimit());
}

/** GET /packages */
export async function listPackages(userId: string): Promise<{ items: AiPackageDTO[]; wallet: AiWalletDTO; service: AiServiceStatusDTO }> {
  const [packages, counts, wallet, limit] = await Promise.all([
    prisma.aiPackage.findMany({ where: { active: true }, orderBy: [{ sortOrder: 'asc' }, { price: 'asc' }] }),
    prisma.aiPurchase.groupBy({ by: ['aiPackageId'], where: { userId, status: 'COMPLETED' }, _count: { _all: true } }),
    walletDTO(userId),
    dailyGenerationLimit(),
  ]);
  const service = toServiceStatusDTO(limit);
  const countOf = (id: string) => counts.find((c) => c.aiPackageId === id)?._count._all ?? 0;
  return { items: packages.map((pkg) => toPackageDTO(pkg, countOf(pkg.id), service.available)), wallet, service };
}

/** GET /wallet - balances + today's usage. */
export async function getWalletView(userId: string) {
  const dayStart = karachiDayStart();
  const [wallet, limit, today, inProgress] = await Promise.all([
    walletDTO(userId),
    dailyGenerationLimit(),
    prisma.aiGeneration.count({ where: { session: { userId }, createdAt: { gte: dayStart }, status: { not: 'FAILED' } } }),
    prisma.aiGeneration.count({ where: { session: { userId }, status: { in: ['QUEUED', 'PROCESSING'] } } }),
  ]);
  return { ...wallet, usage: { generationsToday: today, dailyGenerationLimit: limit, inProgress, maxInProgress: MAX_IN_PROGRESS_PER_USER } };
}

/** GET /wallet/transactions */
export async function listCreditTransactions(userId: string, query: PageQuery) {
  return paginate<Prisma.AiCreditTxnGetPayload<{ include: { aiPackage: { select: { name: true } } } }>, AiCreditTxnDTO>(
    query,
    (args) => prisma.aiCreditTxn.findMany({ where: { userId }, include: { aiPackage: { select: { name: true } } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...args }),
    () => prisma.aiCreditTxn.count({ where: { userId } }),
    toCreditTxnDTO,
  );
}

/** Result of POST /packages/:id/purchase. */
export interface PurchaseResultDTO {
  status: 'GRANTED' | 'PENDING_PAYMENT';
  /** "AI_PACKAGE" while a payment is needed (pay with `/pay?purpose=AI_PACKAGE&referenceId=<referenceId>`), else null. */
  purpose: 'AI_PACKAGE' | null;
  /** The AiPurchase id to pay (= purchase.id) while a payment is needed, else null. */
  referenceId: string | null;
  purchase: AiPurchaseDTO;
  /** For PENDING_PAYMENT: pay it through PAYMENTS (`/pay?purpose=AI_PACKAGE&referenceId=<purchase.id>`). */
  payment: { purpose: 'AI_PACKAGE'; referenceId: string; amount: number; route: string } | null;
  wallet: AiWalletDTO;
}

/** POST /packages/:id/purchase - free intro granted at once (verified phone), paid packages → payment. */
export async function purchasePackage(user: Pick<AuthUser, 'id' | 'phoneVerified'>, packageId: string): Promise<PurchaseResultDTO> {
  const pkg = await prisma.aiPackage.findUnique({ where: { id: packageId } });
  if (!pkg || !pkg.active) throw notFound('This package is not available.');
  assertAiAvailable();
  if (pkg.price === 0) {
    // Anti-abuse (openai.md §9.6): the free intro costs us real API money, so it needs a verified mobile number.
    if (!user.phoneVerified) throw phoneVerificationRequired('Please verify your mobile number to claim your free design.');
    const { purchase } = await grantFreePackage(user.id, pkg);
    return { status: 'GRANTED', purpose: null, referenceId: null, purchase: toPurchaseDTO({ ...purchase, aiPackage: pkg }), payment: null, wallet: await walletDTO(user.id) };
  }
  const purchase = await startPaidPurchase(user.id, pkg);
  return {
    status: 'PENDING_PAYMENT',
    purpose: 'AI_PACKAGE',
    referenceId: purchase.id,
    purchase: toPurchaseDTO({ ...purchase, aiPackage: pkg }),
    payment: {
      purpose: 'AI_PACKAGE',
      referenceId: purchase.id,
      amount: purchase.price,
      route: `/pay?purpose=AI_PACKAGE&referenceId=${purchase.id}&returnTo=${encodeURIComponent('/design/packages')}`,
    },
    wallet: await walletDTO(user.id),
  };
}

/** GET /purchases/:id */
export async function getPurchase(userId: string, purchaseId: string): Promise<AiPurchaseDTO & { wallet: AiWalletDTO }> {
  const purchase = await prisma.aiPurchase.findFirst({ where: { id: purchaseId, userId }, include: { aiPackage: { select: { id: true, code: true, name: true } } } });
  if (!purchase) throw notFound('Purchase not found.');
  return { ...toPurchaseDTO(purchase), wallet: await walletDTO(userId) };
}

// ---------------------------------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------------------------------

const sessionInclude = {
  originalMedia: true,
  city: { select: { id: true, name: true } },
  generations: { include: { resultMedia: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] },
} satisfies Prisma.AiDesignSessionInclude;

/** Full session view (GET /sessions/:id). */
export interface AiSessionDTO extends AiSessionSummaryDTO {
  consentAt: string;
  consentVersion: string | null;
  details: DesignDetails;
  analysis: ReturnType<typeof toAnalysisDTO>;
  generations: AiGenerationDTO[];
  wallet: AiWalletDTO;
  actions: { canGenerateInitial: boolean; canGenerateVariation: boolean; canRetry: boolean; inProgress: number };
  labels: { concept: string; estimate: string; testMode: string | null };
}

/** GET /sessions/:id */
export async function getSessionView(userId: string, sessionId: string): Promise<AiSessionDTO> {
  const session = await prisma.aiDesignSession.findFirst({ where: { id: sessionId, userId }, include: sessionInclude });
  if (!session) throw designNotFound();
  const productIds = session.generations.flatMap((g) => (g.status === 'SUCCEEDED' ? recommendationProductIds(g.recommendations) : []));
  const [lookup, projects, wallet] = await Promise.all([
    loadProductLookup(productIds, session.cityId),
    projectsByGeneration(userId, session.generations.map((g) => g.id)),
    walletDTO(userId),
  ]);
  const summary = toSessionSummaryDTO(session);
  const generations = session.generations.map((g) => toGenerationDTO(g, { lookup, projectId: projects.get(g.id) ?? null }));
  const ready = session.status === 'READY';
  const inProgress = session.generations.filter((g) => g.status === 'QUEUED' || g.status === 'PROCESSING').length;
  return {
    ...summary,
    consentAt: session.consentAt.toISOString(),
    consentVersion: session.consentVersion,
    details: parseStoredDetails(session.details),
    analysis: toAnalysisDTO(session.analysis),
    generations,
    wallet,
    actions: {
      canGenerateInitial: ready && !session.generations.some((g) => g.kind === 'INITIAL' && g.status !== 'FAILED'),
      canGenerateVariation: ready && session.generations.some((g) => g.status === 'SUCCEEDED'),
      canRetry: summary.canRetry,
      inProgress,
    },
    labels: { concept: AI_LABELS.concept, estimate: AI_LABELS.estimate, testMode: session.isSimulated ? AI_LABELS.testMode : null },
  };
}

/** GET /sessions */
export async function listSessions(userId: string, query: PageQuery & { status?: 'DRAFT' | 'ANALYZING' | 'READY' | 'FAILED' }) {
  const where: Prisma.AiDesignSessionWhereInput = { userId, ...(query.status ? { status: query.status } : {}) };
  return paginate(
    query,
    (args) =>
      prisma.aiDesignSession.findMany({
        where,
        include: {
          originalMedia: true,
          city: { select: { id: true, name: true } },
          generations: { select: { id: true, status: true, isSaved: true, createdAt: true, resultMedia: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        ...args,
      }),
    () => prisma.aiDesignSession.count({ where }),
    toSessionSummaryDTO,
  );
}

/** POST /sessions - validates the photo, consent and city, then queues the photo analysis. */
export async function createSession(user: Pick<AuthUser, 'id'>, input: CreateSessionInput): Promise<AiSessionDTO> {
  assertAiAvailable();
  const media = await assertMediaOwnedBy(input.originalMediaId, user.id, { kinds: ['AI_ORIGINAL'], field: 'originalMediaId' });
  if (media.visibility !== 'PRIVATE') {
    throw badRequest('This photo cannot be used. Please upload it again from the designer.', { fields: { originalMediaId: 'The photo must be a private AI_ORIGINAL upload.' } });
  }
  const city = await prisma.city.findUnique({ where: { id: input.cityId }, select: { id: true, status: true } });
  if (!city || city.status === 'INACTIVE') throw badRequest('Choose a city in Pakistan where Poday Wala operates.', { fields: { cityId: 'Choose a valid city.' } });

  const wallet = await readWallet(user.id);
  if (wallet.generationCredits < 1) {
    throw insufficientCredits('You need a design credit to start. Claim your free design or choose a package.', { creditType: 'generation', required: 1, available: wallet.generationCredits, route: '/design/packages' });
  }
  const [sessionsToday, sessionLimit] = await Promise.all([
    prisma.aiDesignSession.count({ where: { userId: user.id, createdAt: { gte: karachiDayStart() } } }),
    getSetting<number>(SESSION_LIMIT_SETTING, DEFAULT_SESSION_LIMIT),
  ]);
  if (sessionsToday >= sessionLimit) throw dailyLimitError(`You have started ${sessionLimit} designs today. Please continue one of them or try again tomorrow.`);
  await assertWithinGlobalBudget();

  const config = getAiConfig();
  const session = await withUniqueRef('AID', (ref) =>
    prisma.aiDesignSession.create({
      data: {
        ref,
        userId: user.id,
        originalMediaId: media.id,
        consentAt: new Date(),
        consentVersion: AI_CONSENT_VERSION,
        cityId: city.id,
        details: input.details as unknown as Prisma.InputJsonValue,
        status: 'ANALYZING',
        isSimulated: config.mode === 'simulator',
      },
      select: { id: true },
    }),
  );
  enqueueAnalysis(session.id);
  return getSessionView(user.id, session.id);
}

/** POST /sessions/:id/retry - re-runs a failed photo analysis (temporary failures only). */
export async function retrySessionAnalysis(userId: string, sessionId: string): Promise<AiSessionDTO> {
  assertAiAvailable();
  const session = await prisma.aiDesignSession.findFirst({ where: { id: sessionId, userId }, select: { id: true, status: true, errorCode: true } });
  if (!session) throw designNotFound();
  if (session.status !== 'FAILED') throw conflict('This design does not need a retry.', { reason: 'NOT_FAILED' });
  if (!RETRYABLE_SESSION_CODES.has(session.errorCode ?? '')) {
    throw conflict('This photo cannot be used for a design. Please start a new design with a different photo.', { reason: 'NOT_RETRYABLE', errorCode: session.errorCode });
  }
  await assertWithinGlobalBudget();
  const updated = await prisma.aiDesignSession.updateMany({
    where: { id: sessionId, userId, status: 'FAILED' },
    data: { status: 'ANALYZING', error: null, errorCode: null, heartbeatAt: null },
  });
  if (updated.count > 0) enqueueAnalysis(sessionId);
  return getSessionView(userId, sessionId);
}

/** DELETE /sessions/:id - deletes the session, its designs and the images nothing else uses (privacy). */
export async function deleteSession(userId: string, sessionId: string): Promise<{ deleted: true; deletedImages: number; keptImages: number; message: string }> {
  const mediaIds = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "AiDesignSession" WHERE "id" = ${sessionId}::uuid AND "userId" = ${userId}::uuid FOR UPDATE`;
    const session = await tx.aiDesignSession.findFirst({
      where: { id: sessionId, userId },
      select: { id: true, status: true, heartbeatAt: true, originalMediaId: true, generations: { select: { status: true, resultMediaId: true } } },
    });
    if (!session) throw designNotFound();
    const analysing = session.status === 'ANALYZING';
    if (analysing || session.generations.some((g) => g.status === 'QUEUED' || g.status === 'PROCESSING')) {
      throw conflict('Your design is still being created. Please wait until it is ready, then delete it.', { reason: 'WORK_IN_PROGRESS' });
    }
    await tx.aiDesignSession.delete({ where: { id: session.id } });
    return [session.originalMediaId, ...session.generations.flatMap((g) => (g.resultMediaId ? [g.resultMediaId] : []))];
  });
  let deletedImages = 0;
  let keptImages = 0;
  for (const mediaId of new Set(mediaIds)) {
    const media = await prisma.mediaAsset.findUnique({ where: { id: mediaId } });
    if (!media) continue;
    if (media.ownerUserId !== userId || (await isMediaAttached(media.id))) {
      keptImages += 1;
      continue;
    }
    try {
      await deleteMedia(media);
      deletedImages += 1;
    } catch (error) {
      keptImages += 1;
      logger.info({ err: error, mediaId }, 'AI image kept after session deletion (still in use)');
    }
  }
  return {
    deleted: true,
    deletedImages,
    keptImages,
    message: keptImages > 0 ? 'Design deleted. Photos you added to a project request stay with that project.' : 'Design and photos deleted.',
  };
}

// ---------------------------------------------------------------------------------------------------
// Generations
// ---------------------------------------------------------------------------------------------------

function dailyLimitError(message: string): AppError {
  const now = new Date();
  const retryAfter = Math.ceil((karachiNextDayStart(now).getTime() - now.getTime()) / 1000);
  return new AppError('AI_DAILY_LIMIT_REACHED', message, { statusCode: 429, details: { retryAfterSeconds: retryAfter }, headers: { 'retry-after': String(retryAfter) } });
}

function tooManyInProgress(): AppError {
  return new AppError('AI_TOO_MANY_IN_PROGRESS', `You already have ${MAX_IN_PROGRESS_PER_USER} designs being created. Please wait until one is ready.`, {
    statusCode: 429,
    details: { maxInProgress: MAX_IN_PROGRESS_PER_USER, retryAfterSeconds: 30 },
    headers: { 'retry-after': '30' },
  });
}

/** Locks the session row and re-checks it belongs to the user and is READY (inside the credit transaction). */
async function lockReadySession(tx: Prisma.TransactionClient, userId: string, sessionId: string) {
  await tx.$queryRaw`SELECT "id" FROM "AiDesignSession" WHERE "id" = ${sessionId}::uuid AND "userId" = ${userId}::uuid FOR UPDATE`;
  const session = await tx.aiDesignSession.findFirst({ where: { id: sessionId, userId }, select: { id: true, status: true } });
  if (!session) throw designNotFound();
  if (session.status !== 'READY') throw conflict('This design is not ready yet.', { reason: 'SESSION_NOT_READY' });
}

/** Common checks inside the credit transaction: in-flight cap, daily cap. */
async function assertUserCapacity(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  const inProgress = await tx.aiGeneration.count({ where: { session: { userId }, status: { in: ['QUEUED', 'PROCESSING'] } } });
  if (inProgress >= MAX_IN_PROGRESS_PER_USER) throw tooManyInProgress();
  const limit = await dailyGenerationLimit();
  const today = await tx.aiGeneration.count({ where: { session: { userId }, createdAt: { gte: karachiDayStart() }, status: { not: 'FAILED' } } });
  if (today >= limit) throw dailyLimitError(`You have reached today's limit of ${limit} designs. Please try again tomorrow - your credits are safe.`);
}

/** POST /sessions/:id/generations - consumes 1 generation credit and queues the design. */
export async function createGeneration(userId: string, sessionId: string, input: CreateGenerationInput): Promise<{ generation: AiGenerationDTO; wallet: AiWalletDTO }> {
  assertAiAvailable();
  const session = await prisma.aiDesignSession.findFirst({ where: { id: sessionId, userId }, include: { city: { select: { name: true } } } });
  if (!session) throw designNotFound();
  if (session.status === 'ANALYZING') throw conflict('We are still looking at your photo. Please wait a moment.', { reason: 'SESSION_ANALYZING' });
  if (session.status !== 'READY' || !session.cityId) {
    throw conflict('We could not use the photo of this design. Please start a new design.', { reason: 'SESSION_NOT_READY' });
  }
  await assertWithinGlobalBudget();
  const details = parseStoredDetails(session.details);
  const analysis = parseStoredAnalysis(session.analysis);
  const style = input.style ?? details.style;
  const names = promptNamesFromCandidates(await loadCatalogCandidates(session.cityId, details), details);
  const config = getAiConfig();
  const simulated = config.mode === 'simulator';
  const cityName = session.city?.name ?? 'Pakistan';

  const generation = await prisma.$transaction(async (tx) => {
    const wallet = await lockWallet(tx, userId);
    await lockReadySession(tx, userId, sessionId);
    await assertUserCapacity(tx, userId);
    const existing = await tx.aiGeneration.findMany({ where: { sessionId }, select: { kind: true, status: true } });
    if (input.kind === 'INITIAL' && existing.some((g) => g.kind === 'INITIAL' && g.status !== 'FAILED')) {
      throw conflict('This design already has its first concept. Ask for a variation instead.', { reason: 'INITIAL_EXISTS' });
    }
    if (input.kind === 'VARIATION' && !existing.some((g) => g.status === 'SUCCEEDED')) {
      throw conflict('Create the first design concept before asking for variations.', { reason: 'NO_CONCEPT_YET' });
    }
    if (wallet.generationCredits < 1) {
      throw insufficientCredits('You have no design credits left. Choose a package to create more designs.', { creditType: 'generation', required: 1, available: wallet.generationCredits, route: '/design/packages' });
    }
    const conceptNumber = existing.filter((g) => g.kind !== 'EDIT' && g.status !== 'FAILED').length + 1;
    const prompt = buildDesignPrompt({ kind: input.kind, conceptNumber, cityName, details, style, analysis, plantNames: names.plantNames, materialNames: names.materialNames });
    const created = await tx.aiGeneration.create({
      data: { sessionId, kind: input.kind, style, prompt, model: simulated ? SIMULATOR_MODEL : config.imageModel, status: 'QUEUED', isSimulated: simulated },
      select: { id: true },
    });
    await tx.aiCreditWallet.update({ where: { userId }, data: { generationCredits: { decrement: 1 } } });
    await tx.aiCreditTxn.create({
      data: { userId, kind: 'CONSUME', generationDelta: -1, aiGenerationId: created.id, note: `${input.kind === 'INITIAL' ? 'Design concept' : 'Design variation'} for ${session.ref}` },
    });
    return created;
  });
  enqueueGeneration(generation.id);
  return { generation: await getGenerationView(userId, generation.id), wallet: await walletDTO(userId) };
}

/** POST /generations/:id/edit - moderates the instruction, consumes 1 edit credit and queues the edit. */
export async function editGeneration(userId: string, generationId: string, instruction: string): Promise<{ generation: AiGenerationDTO; wallet: AiWalletDTO }> {
  assertAiAvailable();
  const parent = await prisma.aiGeneration.findFirst({
    where: { id: generationId, session: { userId } },
    select: { id: true, status: true, resultMediaId: true, style: true, sessionId: true, session: { select: { ref: true, city: { select: { name: true } } } } },
  });
  if (!parent) throw designNotFound();
  if (parent.status !== 'SUCCEEDED' || !parent.resultMediaId) throw conflict('Only a finished design can be edited.', { reason: 'NOT_EDITABLE' });
  await assertWithinGlobalBudget();

  // Free OpenAI moderation of the customer's text before any credit is used (fail closed).
  let moderation: { flagged: boolean; categories: string[] };
  try {
    moderation = await getAiEngine().moderate({ userId, sessionId: parent.sessionId, generationId: parent.id, text: instruction });
  } catch (error) {
    logger.warn({ err: error, generationId }, 'Edit instruction could not be moderated');
    throw providerError("We couldn't check your request right now. Please try again in a moment.");
  }
  if (moderation.flagged) {
    const message = "We can't make this change. Please describe a change to the garden, for example plants, paving, lighting or a water feature.";
    throw badRequest(message, { reason: 'AI_CONTENT_BLOCKED', fields: { instruction: message } });
  }

  const config = getAiConfig();
  const simulated = config.mode === 'simulator';
  const prompt = buildEditPrompt({ instruction, cityName: parent.session.city?.name ?? 'Pakistan' });
  const generation = await prisma.$transaction(async (tx) => {
    const wallet = await lockWallet(tx, userId);
    await lockReadySession(tx, userId, parent.sessionId);
    await assertUserCapacity(tx, userId);
    if (wallet.editCredits < 1) {
      throw insufficientCredits('You have no edit credits left. Choose a package to make more changes.', { creditType: 'edit', required: 1, available: wallet.editCredits, route: '/design/packages' });
    }
    const created = await tx.aiGeneration.create({
      data: {
        sessionId: parent.sessionId,
        parentGenerationId: parent.id,
        kind: 'EDIT',
        style: parent.style,
        instruction,
        prompt,
        model: simulated ? SIMULATOR_MODEL : config.imageModel,
        status: 'QUEUED',
        isSimulated: simulated,
      },
      select: { id: true },
    });
    await tx.aiCreditWallet.update({ where: { userId }, data: { editCredits: { decrement: 1 } } });
    await tx.aiCreditTxn.create({ data: { userId, kind: 'CONSUME', editDelta: -1, aiGenerationId: created.id, note: `Design edit for ${parent.session.ref}` } });
    return created;
  });
  enqueueGeneration(generation.id);
  return { generation: await getGenerationView(userId, generation.id), wallet: await walletDTO(userId) };
}

/** GET /generations/:id */
export async function getGenerationView(userId: string, generationId: string): Promise<AiGenerationDTO> {
  const row = await prisma.aiGeneration.findFirst({ where: { id: generationId, session: { userId } }, include: { resultMedia: true, session: { select: { cityId: true } } } });
  if (!row) throw designNotFound();
  const [lookup, projects] = await Promise.all([
    loadProductLookup(row.status === 'SUCCEEDED' ? recommendationProductIds(row.recommendations) : [], row.session.cityId),
    projectsByGeneration(userId, [row.id]),
  ]);
  return toGenerationDTO(row, { lookup, projectId: projects.get(row.id) ?? null });
}

/** POST /generations/:id/save - saves (or with `saved: false` un-saves) a finished design. */
export async function saveGeneration(userId: string, generationId: string, saved: boolean): Promise<AiGenerationDTO> {
  const row = await prisma.aiGeneration.findFirst({ where: { id: generationId, session: { userId } }, select: { id: true, status: true, isSaved: true } });
  if (!row) throw designNotFound();
  if (row.status !== 'SUCCEEDED') throw conflict('Only a finished design can be saved.', { reason: 'NOT_FINISHED' });
  if (row.isSaved !== saved) {
    await prisma.aiGeneration.update({ where: { id: row.id }, data: { isSaved: saved, savedAt: saved ? new Date() : null } });
  }
  return getGenerationView(userId, generationId);
}

/** One saved design (GET /designs). */
export interface AiSavedDesignDTO {
  generationId: string;
  sessionId: string;
  sessionRef: string;
  kind: string;
  styleLabel: string | null;
  spaceTypeLabel: string | null;
  city: { id: string; name: string } | null;
  image: ReturnType<typeof toImageDTO>;
  description: string | null;
  estimateTotal: number | null;
  estimateStatus: string | null;
  isSimulated: boolean;
  projectId: string | null;
  savedAt: string | null;
  createdAt: string;
  labels: { concept: string; estimate: string; testMode: string | null };
}

/** GET /designs - the caller's saved designs, most recently saved first. */
export async function listSavedDesigns(userId: string, query: PageQuery) {
  const where: Prisma.AiGenerationWhereInput = { isSaved: true, status: 'SUCCEEDED', session: { userId } };
  const page = await paginate(
    query,
    (args) =>
      prisma.aiGeneration.findMany({
        where,
        include: { resultMedia: true, session: { select: { id: true, ref: true, details: true, city: { select: { id: true, name: true } } } } },
        orderBy: [{ savedAt: 'desc' }, { createdAt: 'desc' }],
        ...args,
      }),
    () => prisma.aiGeneration.count({ where }),
  );
  const projects = await projectsByGeneration(userId, page.items.map((g) => g.id));
  const items: AiSavedDesignDTO[] = page.items.map((g) => {
    const details = g.session.details as Record<string, unknown> | null;
    const estimate = g.estimate as unknown as IndicativeEstimate | null;
    const priced = estimate && (estimate.status === 'COMPLETE' || estimate.status === 'PARTIAL');
    return {
      generationId: g.id,
      sessionId: g.session.id,
      sessionRef: g.session.ref,
      kind: g.kind,
      styleLabel: g.style ? optionLabel(STYLES, g.style) : null,
      spaceTypeLabel: typeof details?.spaceType === 'string' ? optionLabel(SPACE_TYPES, details.spaceType) : null,
      city: g.session.city,
      image: toImageDTO(g.resultMedia),
      description: g.description,
      estimateTotal: priced ? estimate.total : null,
      estimateStatus: estimate?.status ?? null,
      isSimulated: g.isSimulated,
      projectId: projects.get(g.id) ?? null,
      savedAt: g.savedAt?.toISOString() ?? null,
      createdAt: g.createdAt.toISOString(),
      labels: { concept: AI_LABELS.concept, estimate: AI_LABELS.estimate, testMode: g.isSimulated ? AI_LABELS.testMode : null },
    };
  });
  return { ...page, items };
}

// ---------------------------------------------------------------------------------------------------
// Convert to project
// ---------------------------------------------------------------------------------------------------

/** Result of POST /generations/:id/convert-to-project. */
export interface ConvertResultDTO {
  projectId: string;
  ref: string;
  status: string;
  /** Where the app goes next: the request wizard for a DRAFT, else the project screen. */
  route: string;
  /** false when this design already had a project (returned instead of a duplicate). */
  created: boolean;
}

/** POST /generations/:id/convert-to-project - creates (once) a DRAFT project from a finished design. */
export async function convertGenerationToProject(userId: string, generationId: string): Promise<ConvertResultDTO> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "AiGeneration" WHERE "id" = ${generationId}::uuid FOR UPDATE`;
      const generation = await tx.aiGeneration.findFirst({ where: { id: generationId, session: { userId } }, include: { session: true } });
      if (!generation) throw designNotFound();
      if (generation.status !== 'SUCCEEDED' || !generation.resultMediaId) throw conflict('Only a finished design can be turned into a project.', { reason: 'NOT_FINISHED' });
      const session = generation.session;
      if (!session.cityId) throw badRequest('This design has no city. Please start a new design.');

      const existing = await tx.project.findFirst({ where: { customerId: userId, aiDesignId: generation.id, status: { not: 'CANCELLED' } }, orderBy: { createdAt: 'desc' }, select: { id: true, ref: true, status: true } });
      if (existing) {
        return {
          projectId: existing.id,
          ref: existing.ref,
          status: existing.status,
          route: existing.status === 'DRAFT' ? `/request/new?projectId=${existing.id}` : `/project/${existing.id}`,
          created: false,
        };
      }

      const details = parseStoredDetails(session.details);
      const recs = generation.recommendations as unknown as StoredRecommendations | null;
      const estimate = generation.estimate as unknown as IndicativeEstimate | null;
      const slugs = new Set<CategorySlug>();
      for (const task of recs?.tasks ?? []) slugs.add(task.categorySlug);
      for (const material of recs?.materials ?? []) slugs.add(material.categorySlug as CategorySlug);
      if ((recs?.plants ?? []).length > 0) slugs.add('plants-soft-landscaping');
      const categories = await tx.category.findMany({ where: { slug: { in: [...slugs] }, active: true }, select: { id: true, slug: true } });
      const categoryIds = categories.map((c) => c.id);
      const serviceCandidates = [...new Set((recs?.tasks ?? []).flatMap((t) => (t.serviceId ? [t.serviceId] : [])))];
      const services = serviceCandidates.length
        ? await tx.service.findMany({ where: { id: { in: serviceCandidates }, active: true, categoryId: { in: categoryIds } }, select: { id: true } })
        : [];
      const spaceLabel = optionLabel(SPACE_TYPES, details.spaceType);
      const styleLabel = optionLabel(STYLES, generation.style ?? details.style);
      const { areaSqft } = customerArea(details);
      const { lengthFt, widthFt } = details.dimensions;
      const description = [
        generation.description,
        `Created from AI design ${session.ref}. ${AI_LABELS.concept}. Any cost shown is an ${AI_LABELS.estimate.toLowerCase()}.`,
        details.notes ? `My notes: ${details.notes}` : null,
      ]
        .filter(Boolean)
        .join('\n\n');

      const project = await createDraftProject(
        {
          customerId: userId,
          title: `${styleLabel} ${spaceLabel.toLowerCase()} makeover`,
          description: description.slice(0, 4000),
          source: 'AI_DESIGN',
          cityId: session.cityId,
          categoryIds,
          serviceIds: services.map((s) => s.id),
          propertyType: details.spaceType === 'farmhouse' ? 'FARMHOUSE' : 'HOUSE',
          areaSqft,
          dimensions: lengthFt && widthFt ? { lengthFt, widthFt } : null,
          budgetMin: details.budgetMin ?? null,
          budgetMax: details.budgetMax ?? null,
          aiDesignId: generation.id,
          photos: [
            { mediaId: session.originalMediaId, kind: 'AI_ORIGINAL', caption: 'Current space (customer photo)' },
            { mediaId: generation.resultMediaId, kind: 'AI_DESIGN', caption: AI_LABELS.concept },
          ],
          indicativeEstimate: estimate ? (estimate as unknown as Prisma.InputJsonValue) : null,
          materialsList: recs?.materialsList ? (recs.materialsList as unknown as Prisma.InputJsonValue) : null,
        },
        tx,
      );
      await tx.aiDesignSession.update({ where: { id: session.id }, data: { projectId: project.id } });
      return { projectId: project.id, ref: project.ref, status: 'DRAFT', route: project.route, created: true };
    },
    { timeout: 20_000, maxWait: 10_000 },
  );
}

// ---------------------------------------------------------------------------------------------------
// Account deletion support
// ---------------------------------------------------------------------------------------------------

/**
 * Deletes every AI design session of a user and the images nothing else uses (for account deletion -
 * call after the account is anonymised). In-flight generations are failed first. Never throws.
 */
export async function purgeAiDataForUser(userId: string): Promise<{ sessions: number; images: number }> {
  let sessions = 0;
  let images = 0;
  try {
    const inFlight = await prisma.aiGeneration.findMany({ where: { session: { userId }, status: { in: ['QUEUED', 'PROCESSING'] } }, select: { id: true } });
    for (const row of inFlight) await failGeneration(row.id, 'STALE', 'Stopped because the account was deleted.');
    await prisma.aiDesignSession.updateMany({ where: { userId, status: 'ANALYZING' }, data: { status: 'FAILED', errorCode: 'STALE', error: 'Stopped because the account was deleted.', heartbeatAt: null } });
    const rows = await prisma.aiDesignSession.findMany({ where: { userId }, select: { id: true } });
    for (const row of rows) {
      const result = await deleteSession(userId, row.id).catch((error: unknown) => {
        logger.warn({ err: error, sessionId: row.id }, 'AI session could not be purged');
        return null;
      });
      if (result) {
        sessions += 1;
        images += result.deletedImages;
      }
    }
  } catch (error) {
    logger.error({ err: error, userId }, 'AI data purge failed');
  }
  return { sessions, images };
}
