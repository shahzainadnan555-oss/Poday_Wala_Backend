/**
 * DTOs of /api/v1/ai - OWNER: AI. Rows are never returned raw: prompts, model ids of failed calls, costs and
 * other users' data stay on the server; private images are returned as short-lived signed URLs.
 */
import { prisma, type AiCreditTxn, type AiDesignSession, type AiGeneration, type AiPackage, type AiPurchase, type MediaAsset } from '../../lib/db';
import { productCardInclude, toProductCardDTO, type ProductCardDTO } from '../catalog/dto';
import { purchasableProductWhere } from '../catalog/purchasable';
import { mediaUrl } from '../media/service';
import { aiServiceMode, getAiConfig, AI_UNAVAILABLE_MESSAGE } from './config';
import { AI_CONSENT_TEXT, AI_CONSENT_VERSION } from './consent';
import type { IndicativeEstimate } from './estimate';
import { AI_LABELS, SPACE_TYPES, STYLES, ZONE_LABELS, optionLabel, optionLists, type Zone } from './options';
import { RETRYABLE_SESSION_CODES, parseStoredAnalysis, type StoredRecommendations } from './pipeline';
import { INSTRUCTION_MAX_LENGTH, NOTES_MAX_LENGTH } from './schemas';

/** Max generations of one user that may be queued/processing at the same time. */
export const MAX_IN_PROGRESS_PER_USER = 2;

// ---------------------------------------------------------------------------------------------------
// Service status & options
// ---------------------------------------------------------------------------------------------------

export interface AiServiceStatusDTO {
  available: boolean;
  mode: 'LIVE' | 'TEST_MODE' | 'UNAVAILABLE';
  message: string | null;
  labels: { concept: string; estimate: string; testMode: string; notInCatalog: string };
  limits: { dailyGenerationLimit: number; maxInProgress: number; notesMaxLength: number; instructionMaxLength: number };
  consent: { version: string; text: string };
}

export function toServiceStatusDTO(dailyGenerationLimit: number): AiServiceStatusDTO {
  const mode = aiServiceMode(getAiConfig());
  return {
    available: mode !== 'UNAVAILABLE',
    mode,
    message: mode === 'UNAVAILABLE' ? AI_UNAVAILABLE_MESSAGE : mode === 'TEST_MODE' ? AI_LABELS.testMode : null,
    labels: { concept: AI_LABELS.concept, estimate: AI_LABELS.estimate, testMode: AI_LABELS.testMode, notInCatalog: AI_LABELS.notInCatalog },
    limits: { dailyGenerationLimit, maxInProgress: MAX_IN_PROGRESS_PER_USER, notesMaxLength: NOTES_MAX_LENGTH, instructionMaxLength: INSTRUCTION_MAX_LENGTH },
    consent: { version: AI_CONSENT_VERSION, text: AI_CONSENT_TEXT },
  };
}

export function toConfigDTO(dailyGenerationLimit: number) {
  return { service: toServiceStatusDTO(dailyGenerationLimit), options: optionLists() };
}

// ---------------------------------------------------------------------------------------------------
// Packages, wallet, purchases
// ---------------------------------------------------------------------------------------------------

export interface AiWalletDTO {
  generationCredits: number;
  editCredits: number;
  reportCredits: number;
  /** The free intro package was already claimed. */
  introClaimed: boolean;
}

export function toWalletDTO(wallet: { generationCredits: number; editCredits: number; reportCredits: number }, introClaimed: boolean): AiWalletDTO {
  return { generationCredits: wallet.generationCredits, editCredits: wallet.editCredits, reportCredits: wallet.reportCredits, introClaimed };
}

export interface AiPackageDTO {
  id: string;
  code: string;
  name: string;
  description: string | null;
  /** Whole PKR; 0 = free. */
  price: number;
  isFree: boolean;
  generationCredits: number;
  editCredits: number;
  includesMaterialReport: boolean;
  validityDays: number | null;
  perUserLimit: number | null;
  /** Completed purchases/claims of this package by the caller. */
  purchasedCount: number;
  canPurchase: boolean;
  /** Why it cannot be bought/claimed now (user-safe), else null. */
  unavailableReason: string | null;
}

export function toPackageDTO(pkg: AiPackage, purchasedCount: number, serviceAvailable: boolean): AiPackageDTO {
  const limitReached = pkg.price === 0 ? purchasedCount >= (pkg.perUserLimit ?? 1) : pkg.perUserLimit !== null && purchasedCount >= pkg.perUserLimit;
  const unavailableReason = !serviceAvailable ? AI_UNAVAILABLE_MESSAGE : limitReached ? (pkg.price === 0 ? 'You have already used your free design.' : 'You have reached the limit for this package.') : null;
  return {
    id: pkg.id,
    code: pkg.code,
    name: pkg.name,
    description: pkg.description,
    price: pkg.price,
    isFree: pkg.price === 0,
    generationCredits: pkg.generationCredits,
    editCredits: pkg.editCredits,
    includesMaterialReport: pkg.includesMaterialReport,
    validityDays: pkg.validityDays,
    perUserLimit: pkg.price === 0 ? (pkg.perUserLimit ?? 1) : pkg.perUserLimit,
    purchasedCount,
    canPurchase: unavailableReason === null,
    unavailableReason,
  };
}

export interface AiPurchaseDTO {
  id: string;
  packageId: string;
  packageCode: string;
  packageName: string;
  status: AiPurchase['status'];
  price: number;
  paymentId: string | null;
  createdAt: string;
  completedAt: string | null;
}

export function toPurchaseDTO(purchase: AiPurchase & { aiPackage: Pick<AiPackage, 'id' | 'code' | 'name'> }): AiPurchaseDTO {
  return {
    id: purchase.id,
    packageId: purchase.aiPackage.id,
    packageCode: purchase.aiPackage.code,
    packageName: purchase.aiPackage.name,
    status: purchase.status,
    price: purchase.price,
    paymentId: purchase.paymentId,
    createdAt: purchase.createdAt.toISOString(),
    completedAt: purchase.completedAt?.toISOString() ?? null,
  };
}

export interface AiCreditTxnDTO {
  id: string;
  kind: AiCreditTxn['kind'];
  generationDelta: number;
  editDelta: number;
  reportDelta: number;
  note: string | null;
  packageName: string | null;
  generationId: string | null;
  paymentId: string | null;
  createdAt: string;
}

export function toCreditTxnDTO(txn: AiCreditTxn & { aiPackage: { name: string } | null }): AiCreditTxnDTO {
  return {
    id: txn.id,
    kind: txn.kind,
    generationDelta: txn.generationDelta,
    editDelta: txn.editDelta,
    reportDelta: txn.reportDelta,
    note: txn.note,
    packageName: txn.aiPackage?.name ?? null,
    generationId: txn.aiGenerationId,
    paymentId: txn.paymentId,
    createdAt: txn.createdAt.toISOString(),
  };
}

// ---------------------------------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------------------------------

export interface AiImageDTO {
  mediaId: string;
  /** Short-lived signed URL (private media) - refetch the parent resource when it expires. */
  url: string;
  width: number;
  height: number;
}

export function toImageDTO(media: Pick<MediaAsset, 'id' | 'storageKey' | 'visibility' | 'width' | 'height'> | null | undefined): AiImageDTO | null {
  if (!media) return null;
  return { mediaId: media.id, url: mediaUrl(media), width: media.width, height: media.height };
}

// ---------------------------------------------------------------------------------------------------
// Recommendations (enriched with live catalog data)
// ---------------------------------------------------------------------------------------------------

export interface AiRecommendedProductDTO {
  productId: string | null;
  name: string;
  reason: string;
  /** Price per unit when the design was created (whole PKR); null for plants not sold on Poday Wala. */
  price: number | null;
  unitLabel: string | null;
  supplierName: string | null;
  isSample: boolean;
  /** Still purchasable and delivered in the session city. */
  available: boolean;
  availabilityLabel: string;
  /** Live product card (CATALOG ProductCardDTO), null when unknown. */
  product: ProductCardDTO | null;
}

export interface AiRecommendationsDTO {
  source: 'OPENAI' | 'SIMULATOR';
  zones: Array<{ zone: Zone; label: string; sharePercent: number; note: string }>;
  materials: Array<AiRecommendedProductDTO & { zone: Zone; zoneLabel: string; categorySlug: string }>;
  plants: Array<AiRecommendedProductDTO & { placement: string }>;
  tasks: Array<{ categoryId: string | null; categorySlug: string; categoryName: string | null; serviceId: string | null; serviceName: string | null; title: string; description: string }>;
  careTips: string[];
  /** AI suggestions removed because they were not real catalog items. */
  droppedSuggestions: number;
}

/** Live product data for recommendation lists. */
export interface ProductLookup {
  cards: Map<string, ProductCardDTO>;
  available: Set<string>;
  categories: Map<string, { id: string; name: string }>;
}

/** Loads live product cards and availability (in `cityId`) for recommended product ids. */
export async function loadProductLookup(productIds: readonly string[], cityId: string | null): Promise<ProductLookup> {
  const ids = [...new Set(productIds)];
  const [rows, availableRows, categories] = await Promise.all([
    ids.length ? prisma.product.findMany({ where: { id: { in: ids } }, include: productCardInclude }) : Promise.resolve([]),
    ids.length && cityId
      ? prisma.product.findMany({ where: { AND: [{ id: { in: ids } }, purchasableProductWhere({ location: { cityId, areaId: null } })] }, select: { id: true } })
      : Promise.resolve([] as Array<{ id: string }>),
    prisma.category.findMany({ select: { id: true, slug: true, name: true } }),
  ]);
  const now = new Date();
  return {
    cards: new Map(rows.map((row) => [row.id, toProductCardDTO(row, { isSponsored: false, now })])),
    available: new Set(availableRows.map((row) => row.id)),
    categories: new Map(categories.map((c) => [c.slug, { id: c.id, name: c.name }])),
  };
}

/** Product ids referenced by stored recommendations. */
export function recommendationProductIds(value: unknown): string[] {
  const recs = value as StoredRecommendations | null;
  if (!recs || typeof recs !== 'object') return [];
  return [...(recs.materials ?? []).map((m) => m.productId), ...(recs.plants ?? []).flatMap((p) => (p.productId ? [p.productId] : []))];
}

export function toRecommendationsDTO(value: unknown, lookup: ProductLookup): AiRecommendationsDTO | null {
  const recs = value as StoredRecommendations | null;
  if (!recs || typeof recs !== 'object' || recs.version !== 1) return null;
  const product = (productId: string | null) => {
    const card = productId ? (lookup.cards.get(productId) ?? null) : null;
    const available = Boolean(productId && lookup.available.has(productId));
    return { card, available };
  };
  return {
    source: recs.source,
    zones: recs.zones.map((z) => ({ zone: z.zone, label: ZONE_LABELS[z.zone] ?? z.zone, sharePercent: z.sharePercent, note: z.note })),
    materials: recs.materials.map((m) => {
      const { card, available } = product(m.productId);
      return {
        productId: m.productId,
        name: m.name,
        reason: m.reason,
        price: m.price,
        unitLabel: m.unitLabel,
        supplierName: m.supplierName,
        isSample: m.isSample,
        available,
        availabilityLabel: available ? 'Available on Poday Wala' : 'No longer available',
        product: card,
        zone: m.zone,
        zoneLabel: ZONE_LABELS[m.zone] ?? m.zone,
        categorySlug: m.categorySlug,
      };
    }),
    plants: recs.plants.map((p) => {
      const { card, available } = product(p.productId);
      return {
        productId: p.productId,
        name: p.name,
        reason: p.reason,
        price: p.productId ? p.price : null,
        unitLabel: p.unitLabel,
        supplierName: p.supplierName,
        isSample: p.isSample,
        available,
        availabilityLabel: p.productId ? (available ? 'Available on Poday Wala' : 'No longer available') : AI_LABELS.notInCatalog,
        product: card,
        placement: p.placement,
      };
    }),
    tasks: recs.tasks.map((t) => {
      const category = lookup.categories.get(t.categorySlug) ?? null;
      return { categoryId: category?.id ?? null, categorySlug: t.categorySlug, categoryName: category?.name ?? null, serviceId: t.serviceId, serviceName: t.serviceName, title: t.title, description: t.description };
    }),
    careTips: recs.careTips,
    droppedSuggestions: recs.droppedSuggestions,
  };
}

// ---------------------------------------------------------------------------------------------------
// Generations
// ---------------------------------------------------------------------------------------------------

const KIND_LABELS = { INITIAL: 'Design concept', VARIATION: 'Design variation', EDIT: 'Edited design' } as const;

export interface AiGenerationDTO {
  id: string;
  sessionId: string;
  parentGenerationId: string | null;
  kind: AiGeneration['kind'];
  kindLabel: string;
  style: string | null;
  styleLabel: string | null;
  instruction: string | null;
  status: AiGeneration['status'];
  isSimulated: boolean;
  isSaved: boolean;
  savedAt: string | null;
  image: AiImageDTO | null;
  description: string | null;
  recommendations: AiRecommendationsDTO | null;
  estimate: IndicativeEstimate | null;
  error: string | null;
  errorCode: string | null;
  canEdit: boolean;
  canSave: boolean;
  canConvert: boolean;
  /** DRAFT/active project created from this design (null when none). */
  projectId: string | null;
  labels: { concept: string; estimate: string; testMode: string | null };
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export type GenerationRow = AiGeneration & { resultMedia: MediaAsset | null };

export function toGenerationDTO(row: GenerationRow, context: { lookup: ProductLookup; projectId: string | null }): AiGenerationDTO {
  const succeeded = row.status === 'SUCCEEDED' && row.resultMedia !== null;
  return {
    id: row.id,
    sessionId: row.sessionId,
    parentGenerationId: row.parentGenerationId,
    kind: row.kind,
    kindLabel: KIND_LABELS[row.kind],
    style: row.style,
    styleLabel: row.style ? optionLabel(STYLES, row.style) : null,
    instruction: row.instruction,
    status: row.status,
    isSimulated: row.isSimulated,
    isSaved: row.isSaved,
    savedAt: row.savedAt?.toISOString() ?? null,
    image: succeeded ? toImageDTO(row.resultMedia) : null,
    description: row.description,
    recommendations: succeeded ? toRecommendationsDTO(row.recommendations, context.lookup) : null,
    estimate: succeeded ? ((row.estimate as unknown as IndicativeEstimate | null) ?? null) : null,
    error: row.status === 'FAILED' ? row.error : null,
    errorCode: row.status === 'FAILED' ? row.errorCode : null,
    canEdit: succeeded,
    canSave: succeeded,
    canConvert: succeeded,
    projectId: context.projectId,
    labels: { concept: AI_LABELS.concept, estimate: AI_LABELS.estimate, testMode: row.isSimulated ? AI_LABELS.testMode : null },
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
  };
}

/** Projects created from these generations (not cancelled), keyed by generation id. */
export async function projectsByGeneration(userId: string, generationIds: readonly string[]): Promise<Map<string, string>> {
  if (generationIds.length === 0) return new Map();
  const rows = await prisma.project.findMany({
    where: { customerId: userId, aiDesignId: { in: [...generationIds] }, status: { not: 'CANCELLED' } },
    select: { id: true, aiDesignId: true },
    orderBy: { createdAt: 'desc' },
  });
  const map = new Map<string, string>();
  for (const row of rows) if (row.aiDesignId && !map.has(row.aiDesignId)) map.set(row.aiDesignId, row.id);
  return map;
}

// ---------------------------------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------------------------------

export interface AiSessionSummaryDTO {
  id: string;
  ref: string;
  status: AiDesignSession['status'];
  isSimulated: boolean;
  city: { id: string; name: string } | null;
  spaceType: string | null;
  spaceTypeLabel: string | null;
  style: string | null;
  styleLabel: string | null;
  originalImage: AiImageDTO | null;
  /** Latest successful design image (else null). */
  coverImage: AiImageDTO | null;
  generationCount: number;
  savedCount: number;
  projectId: string | null;
  error: string | null;
  errorCode: string | null;
  canRetry: boolean;
  createdAt: string;
  updatedAt: string;
}

export type SessionSummaryRow = AiDesignSession & {
  originalMedia: MediaAsset;
  city: { id: string; name: string } | null;
  generations: Array<Pick<AiGeneration, 'id' | 'status' | 'isSaved' | 'createdAt'> & { resultMedia: MediaAsset | null }>;
};

function detailsField(details: unknown, key: 'spaceType' | 'style'): string | null {
  if (!details || typeof details !== 'object') return null;
  const value = (details as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : null;
}

export function toSessionSummaryDTO(row: SessionSummaryRow): AiSessionSummaryDTO {
  const spaceType = detailsField(row.details, 'spaceType');
  const style = detailsField(row.details, 'style');
  const cover = row.generations.filter((g) => g.status === 'SUCCEEDED' && g.resultMedia).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  return {
    id: row.id,
    ref: row.ref,
    status: row.status,
    isSimulated: row.isSimulated,
    city: row.city ? { id: row.city.id, name: row.city.name } : null,
    spaceType,
    spaceTypeLabel: spaceType ? optionLabel(SPACE_TYPES, spaceType) : null,
    style,
    styleLabel: style ? optionLabel(STYLES, style) : null,
    originalImage: toImageDTO(row.originalMedia),
    coverImage: cover ? toImageDTO(cover.resultMedia) : null,
    generationCount: row.generations.length,
    savedCount: row.generations.filter((g) => g.isSaved).length,
    projectId: row.projectId,
    error: row.status === 'FAILED' ? row.error : null,
    errorCode: row.status === 'FAILED' ? row.errorCode : null,
    canRetry: row.status === 'FAILED' && RETRYABLE_SESSION_CODES.has(row.errorCode ?? ''),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Customer-facing view of the stored analysis (internal prompt hints are left out). */
export function toAnalysisDTO(value: unknown) {
  const analysis = parseStoredAnalysis(value);
  if (!analysis) return null;
  const { editConstraints: _internal, usable: _usable, unusableReason: _reason, ...rest } = analysis;
  return rest;
}
