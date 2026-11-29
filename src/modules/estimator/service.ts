/**
 * Cost estimator - OWNER: ENGAGEMENT (prefix /api/v1/estimator). ARCHITECTURE.md §2 rules 5 & 6:
 * prices come only from supplier products and admin RateCards; missing data is reported, never guessed;
 * every result is labelled INDICATIVE_ESTIMATE with the disclaimer.
 *
 * Saved estimates store the normalised request and the server-computed result (clients never send
 * results). "Request a quote" turns a saved estimate into a DRAFT project (source MANUAL, with the
 * estimate as `indicativeEstimate`) through PROJECTS' createDraftProject - at most one open project per
 * saved estimate (row lock + re-check).
 */
import { prisma, type Prisma, type ProjectStatus } from '../../lib/db';
import { badRequest, conflict, notFound } from '../../lib/errors';
import { paginated, type Paginated } from '../../lib/http';
import { formatPKR } from '../../lib/money';
import { getSetting } from '../../lib/settings';
import { productCardInclude, toProductCardDTO } from '../catalog/dto';
import { purchasableProductWhere } from '../catalog/purchasable';
import { createDraftProject } from '../projects/projects.service';
import { deliveryChargeLabel, quoteDelivery } from '../suppliers/delivery';
import { CALCULATORS, ESTIMATOR_RATE_CARD_KEYS, isCalculatorKey, slotOf, type Calculator, type CalculatorKey } from './calculators';
import type {
  CalculatorsDTO,
  EstimateRequestDTO,
  EstimateResultDTO,
  EstimatorProductDTO,
  RequestQuoteDTO,
  SavedEstimateDTO,
  SavedEstimateSummaryDTO,
} from './dto';
import { ESTIMATE_DISCLAIMER, EstimateBuilder, quantifyProduct, type SlotConfig } from './engine';
import { engineProductInclude, loadProducts, loadRateCards, resolveEstimateLocation, toEngineProduct } from './pricing';
import type { Measure } from './units';

/** Saved estimates kept per user. */
export const MAX_SAVED_ESTIMATES_PER_USER = 100;
/** Candidate products examined by the picker (compatibility is checked in memory). */
const PICKER_CANDIDATES = 400;

/** The calculator for a URL key, or 404. */
export function requireCalculator(key: string): Calculator {
  if (!isCalculatorKey(key)) throw notFound('We could not find this calculator.');
  return CALCULATORS[key];
}

async function wastagePercent(): Promise<number> {
  return getSetting('estimator.wastagePercent');
}

// ---------------------------------------------------------------------------------------------------
// Calculators
// ---------------------------------------------------------------------------------------------------

export async function listCalculators(cityId?: string): Promise<CalculatorsDTO> {
  const location = cityId ? await resolveEstimateLocation(cityId, null) : null;
  const cards = location ? await loadRateCards(ESTIMATOR_RATE_CARD_KEYS, location.city) : null;
  return {
    items: Object.values(CALCULATORS).map((calculator) => ({
      key: calculator.key,
      label: calculator.label,
      description: calculator.description,
      icon: calculator.icon,
      imageKey: `category.${calculator.categorySlug}`,
      categorySlug: calculator.categorySlug,
      inputs: calculator.inputs,
      productSlots: calculator.slots,
      rateCards: calculator.rateCards.map((card) => ({ ...card, available: cards ? cards.has(card.key) : null })),
      notes: calculator.notes,
    })),
    wastagePercent: await wastagePercent(),
    currency: 'PKR',
    disclaimer: ESTIMATE_DISCLAIMER,
    city: location ? { id: location.city.id, name: location.city.name, status: location.city.status } : null,
  };
}

// ---------------------------------------------------------------------------------------------------
// Estimate
// ---------------------------------------------------------------------------------------------------

/** True when the product's category/subcategory is allowed in the slot. */
function productFitsSlot(slot: SlotConfig, product: { categorySlug: string; subcategorySlug: string | null }): boolean {
  return slot.categories.some((place) => place.category === product.categorySlug && product.subcategorySlug !== null && place.subcategories.includes(product.subcategorySlug));
}

/** Input of {@link computeEstimate} (already validated at the top level). */
export interface EstimateInput {
  cityId: string;
  areaId: string | null;
  productId: string | null;
  inputs: unknown;
}

/** Validates the request, loads real prices and computes the estimate. */
export async function computeEstimate(calculatorKey: CalculatorKey, body: EstimateInput): Promise<EstimateResultDTO> {
  const calculator = CALCULATORS[calculatorKey];
  if (!calculator.mainSlot && body.productId) {
    throw badRequest('This calculator takes its products in "inputs.items".', { fields: { productId: 'Choose products in the item list instead.' } });
  }
  const inputs = calculator.parseInputs(body.inputs);
  const location = await resolveEstimateLocation(body.cityId, body.areaId);
  const references = calculator.products(inputs, body.productId);

  const [products, rateCards, wastage] = await Promise.all([
    loadProducts(
      references.map((ref) => ref.productId),
      location.city.id,
    ),
    loadRateCards(
      calculator.rateCards.map((card) => card.key),
      location.city,
    ),
    wastagePercent(),
  ]);
  const fields: Record<string, string> = {};
  for (const ref of references) {
    const product = products.get(ref.productId);
    if (!product) fields[ref.field] = 'This product was not found.';
    else if (!productFitsSlot(ref.slot, product)) fields[ref.field] = `This product cannot be used as a ${ref.slot.label.toLowerCase()} in the ${calculator.label.toLowerCase()} calculator.`;
  }
  const problems = Object.values(fields);
  if (problems.length) throw badRequest(problems.length === 1 ? (problems[0] as string) : 'Please check the selected products.', { fields });

  const builder = new EstimateBuilder({ city: location.city, area: location.area, wastagePercent: wastage, products, rateCards });
  const description = calculator.compute(builder, inputs, body.productId);
  const result = builder.build();
  const request: EstimateRequestDTO = { calculator: calculator.key, cityId: location.city.id, areaId: location.area?.id ?? null, productId: body.productId, inputs };
  return {
    label: 'INDICATIVE_ESTIMATE',
    calculator: calculator.key,
    calculatorLabel: calculator.label,
    currency: 'PKR',
    city: location.city,
    area: location.area,
    summary: description.summary,
    projectTitle: description.projectTitle,
    areaSqFt: description.areaSqFt === null ? null : Math.round(description.areaSqFt * 100) / 100,
    ...result,
    request,
    disclaimer: ESTIMATE_DISCLAIMER,
    generatedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------------------------------
// Product picker
// ---------------------------------------------------------------------------------------------------

/** Query of {@link pickProducts}. */
export interface ProductPickerQuery {
  calculator: CalculatorKey;
  slot: 'main' | 'soil' | 'sprinkler';
  cityId: string;
  areaId?: string;
  q?: string;
  sort: 'price_asc' | 'price_desc' | 'rating';
  page: number;
  pageSize: number;
}

const probeMeasures = (slot: SlotConfig): Measure[] => slot.bases.map((kind) => ({ kind, value: 100 }));

/**
 * Real purchasable products for a calculator slot whose supplier delivers to the city (and area), and
 * whose unit/specs let the estimator work out a quantity. Never boosted by sponsorship.
 */
export async function pickProducts(query: ProductPickerQuery): Promise<Paginated<EstimatorProductDTO>> {
  const calculator = CALCULATORS[query.calculator];
  const slot = slotOf(calculator, query.slot);
  if (!slot) {
    throw badRequest(`The ${calculator.label.toLowerCase()} calculator has no "${query.slot}" product choice.`, { fields: { slot: 'Unknown product choice for this calculator.' } });
  }
  const location = await resolveEstimateLocation(query.cityId, query.areaId);
  const include = {
    ...productCardInclude,
    supplier: { select: { ...productCardInclude.supplier.select, ...engineProductInclude(location.city.id).supplier.select } },
  } satisfies Prisma.ProductInclude;
  const where: Prisma.ProductWhereInput = {
    AND: [
      purchasableProductWhere({ location: { cityId: location.city.id, areaId: location.area?.id ?? null } }),
      {
        OR: slot.categories.flatMap((place) => [
          { category: { slug: place.category }, subcategory: { slug: { in: [...place.subcategories] } } },
          // Products in a level-3 sub-section belong to its section.
          { category: { slug: place.category }, subcategory: { parent: { slug: { in: [...place.subcategories] } } } },
        ]),
      },
      ...(query.q ? [{ OR: [{ name: { contains: query.q, mode: 'insensitive' as const } }, { description: { contains: query.q, mode: 'insensitive' as const } }] }] : []),
    ],
  };
  const orderBy: Prisma.ProductOrderByWithRelationInput[] =
    query.sort === 'price_desc' ? [{ price: 'desc' }, { id: 'asc' }] : query.sort === 'rating' ? [{ ratingAvg: 'desc' }, { ratingCount: 'desc' }, { id: 'asc' }] : [{ price: 'asc' }, { id: 'asc' }];
  const rows = await prisma.product.findMany({ where, include, orderBy, take: PICKER_CANDIDATES });

  const now = new Date();
  const compatible: EstimatorProductDTO[] = [];
  for (const row of rows) {
    const product = toEngineProduct({ ...row, unit: row.unit, category: { slug: row.category.slug, active: true }, subcategory: row.subcategory });
    const outcome = quantifyProduct(probeMeasures(slot), product, slot);
    if (!outcome.ok) continue;
    const quote = quoteDelivery(product.supplier.name, product.supplier.deliveryAreas, {
      cityId: location.city.id,
      cityName: location.city.name,
      areaId: location.area?.id ?? null,
      areaName: location.area?.name ?? null,
    });
    const message =
      product.deliveryChargeType === 'SUPPLIER_AREA_FEE' ? quote.message : `${deliveryChargeLabel(product.deliveryChargeType, product.deliveryCharge, product.unit.shortLabel)} · ${quote.message}`;
    compatible.push({
      ...toProductCardDTO(row, { isSponsored: false, now }),
      estimator: { slot: slot.key, quantityNote: outcome.note, delivery: { available: quote.available, message } },
    });
  }
  const start = (query.page - 1) * query.pageSize;
  return paginated(compatible.slice(start, start + query.pageSize), compatible.length, query);
}

// ---------------------------------------------------------------------------------------------------
// Saved estimates
// ---------------------------------------------------------------------------------------------------

/** A stored estimate result (written by this module; read defensively). */
function readResult(value: Prisma.JsonValue): EstimateResultDTO | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result = value as unknown as EstimateResultDTO;
  return result.label === 'INDICATIVE_ESTIMATE' && Array.isArray(result.lines) && typeof result.total === 'number' ? result : null;
}

const savedInclude = { project: { select: { id: true, ref: true, status: true, customerId: true } } } satisfies Prisma.SavedEstimateInclude;
type SavedRow = Prisma.SavedEstimateGetPayload<{ include: typeof savedInclude }>;

function projectRoute(project: { id: string; status: ProjectStatus }): string {
  return project.status === 'DRAFT' ? `/request/new?projectId=${project.id}` : `/project/${project.id}`;
}

function toSummary(row: SavedRow): SavedEstimateSummaryDTO {
  const result = readResult(row.result);
  const calculator = isCalculatorKey(row.calculator) ? CALCULATORS[row.calculator] : null;
  return {
    id: row.id,
    name: row.name ?? result?.summary ?? 'Saved estimate',
    calculator: row.calculator,
    calculatorLabel: result?.calculatorLabel ?? calculator?.label ?? row.calculator,
    summary: result?.summary ?? '',
    city: result ? { id: result.city.id, name: result.city.name } : null,
    total: result?.total ?? 0,
    status: result?.status ?? 'NO_PRICING_DATA',
    containsSampleData: result?.containsSampleData ?? false,
    lineCount: result?.lines.length ?? 0,
    missingCount: result?.missing.length ?? 0,
    projectId: row.projectId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toSavedDTO(row: SavedRow): SavedEstimateDTO {
  const result = readResult(row.result);
  if (!result) throw conflict('This saved estimate cannot be opened. Please calculate it again.');
  return {
    ...toSummary(row),
    request: result.request,
    result,
    project: row.project && row.project.customerId === row.userId ? { id: row.project.id, ref: row.project.ref, status: row.project.status, route: projectRoute(row.project) } : null,
  };
}

/** Computes (server-side) and stores an estimate. */
export async function saveEstimate(userId: string, body: EstimateInput & { calculator: CalculatorKey; name?: string }): Promise<SavedEstimateDTO> {
  const result = await computeEstimate(body.calculator, body);
  const defaultName = `${result.calculatorLabel} - ${result.summary}`;
  const row = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 AS "locked" FROM pg_advisory_xact_lock(hashtextextended(${`saved-estimates:${userId}`}, 0))`;
    const count = await tx.savedEstimate.count({ where: { userId } });
    if (count >= MAX_SAVED_ESTIMATES_PER_USER) {
      throw conflict(`You can keep up to ${MAX_SAVED_ESTIMATES_PER_USER} saved estimates. Delete some you no longer need first.`);
    }
    return tx.savedEstimate.create({
      data: {
        userId,
        calculator: body.calculator,
        name: (body.name ?? defaultName).slice(0, 80),
        inputs: result.request as unknown as Prisma.InputJsonValue,
        result: result as unknown as Prisma.InputJsonValue,
      },
      include: savedInclude,
    });
  });
  return toSavedDTO(row);
}

export async function listSavedEstimates(userId: string, query: { page: number; pageSize: number }): Promise<Paginated<SavedEstimateSummaryDTO>> {
  const where = { userId };
  const [rows, total] = await Promise.all([
    prisma.savedEstimate.findMany({ where, include: savedInclude, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (query.page - 1) * query.pageSize, take: query.pageSize }),
    prisma.savedEstimate.count({ where }),
  ]);
  return paginated(rows.map(toSummary), total, query);
}

export async function getSavedEstimate(userId: string, id: string): Promise<SavedEstimateDTO> {
  const row = await prisma.savedEstimate.findFirst({ where: { id, userId }, include: savedInclude });
  if (!row) throw notFound('This saved estimate no longer exists.');
  return toSavedDTO(row);
}

export async function deleteSavedEstimate(userId: string, id: string): Promise<void> {
  const result = await prisma.savedEstimate.deleteMany({ where: { id, userId } });
  if (result.count === 0) throw notFound('This saved estimate no longer exists.');
}

/**
 * Creates (once) a DRAFT project from a saved estimate and returns where to continue: the request
 * wizard `/request/new?projectId=<id>` (ARCHITECTURE.md §8). An existing, not cancelled project of the
 * same estimate is returned instead of creating a duplicate.
 */
export async function requestQuoteFromEstimate(userId: string, savedId: string): Promise<RequestQuoteDTO> {
  return prisma.$transaction(
    async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "SavedEstimate" WHERE "id" = ${savedId}::uuid AND "userId" = ${userId}::uuid FOR UPDATE`;
      if (locked.length === 0) throw notFound('This saved estimate no longer exists.');
      const saved = await tx.savedEstimate.findUniqueOrThrow({ where: { id: savedId }, include: savedInclude });
      if (saved.project && saved.project.customerId === userId && saved.project.status !== 'CANCELLED') {
        return { projectId: saved.project.id, projectRef: saved.project.ref, status: saved.project.status, route: projectRoute(saved.project), created: false };
      }
      const result = readResult(saved.result);
      if (!result || !isCalculatorKey(result.calculator)) throw conflict('This saved estimate cannot be used. Please calculate it again.');
      const calculator = CALCULATORS[result.calculator];

      const rateCardIds = result.lines.flatMap((line) => (line.sourceRef.type === 'RATE_CARD' ? [line.sourceRef.id] : []));
      const cards = rateCardIds.length
        ? await tx.rateCard.findMany({
            where: { id: { in: rateCardIds } },
            select: { service: { select: { id: true, active: true, categoryId: true, category: { select: { active: true } } } } },
          })
        : [];
      const services = cards.flatMap((card) => (card.service && card.service.active && card.service.category.active ? [card.service] : []));
      const mainCategory = await tx.category.findUnique({ where: { slug: calculator.categorySlug }, select: { id: true, active: true } });
      const categoryIds = [...new Set([...(mainCategory?.active ? [mainCategory.id] : []), ...services.map((service) => service.categoryId)])];
      const serviceIds = [...new Set(services.map((service) => service.id))];

      const priced = result.status === 'COMPLETE' ? 'all listed items are priced' : 'some items could not be priced and are listed as missing';
      const description = [
        `Created from the Poday Wala cost estimator: ${result.summary}.`,
        `Indicative estimate ${formatPKR(result.total)} based on Poday Wala prices as listed and rate cards (${priced}).`,
        'The final price is in your Poday Wala quotation (after a site visit if needed).',
      ].join(' ');

      const draft = await createDraftProject(
        {
          customerId: userId,
          title: result.projectTitle,
          description: description.slice(0, 2000),
          source: 'MANUAL',
          cityId: result.request.cityId,
          areaId: result.request.areaId,
          categoryIds,
          serviceIds,
          areaSqft: result.areaSqFt,
          indicativeEstimate: {
            label: result.label,
            source: 'ESTIMATOR',
            savedEstimateId: saved.id,
            calculator: result.calculator,
            calculatorLabel: result.calculatorLabel,
            summary: result.summary,
            currency: result.currency,
            total: result.total,
            subtotal: result.subtotal,
            breakdown: result.breakdown,
            wastagePercent: result.wastagePercent,
            status: result.status,
            containsSampleData: result.containsSampleData,
            lines: result.lines,
            missing: result.missing,
            assumptions: result.assumptions,
            disclaimer: result.disclaimer,
            generatedAt: result.generatedAt,
          } as unknown as Prisma.InputJsonValue,
          materialsList: result.lines
            .filter((line) => line.kind === 'MATERIAL' && line.sourceRef.type === 'PRODUCT')
            .map((line) => ({
              productId: line.sourceRef.id,
              name: line.sourceRef.type === 'PRODUCT' ? line.sourceRef.name : line.label,
              supplierName: line.sourceRef.type === 'PRODUCT' ? line.sourceRef.supplierName : null,
              quantity: line.quantity,
              unit: line.unit,
              unitPrice: line.rate,
              amount: line.amount,
              isSample: line.isSample,
            })) as unknown as Prisma.InputJsonValue,
        },
        tx,
      );
      await tx.savedEstimate.update({ where: { id: saved.id }, data: { projectId: draft.id } });
      return { projectId: draft.id, projectRef: draft.ref, status: 'DRAFT' as const, route: draft.route, created: true };
    },
    { timeout: 20_000, maxWait: 10_000 },
  );
}
