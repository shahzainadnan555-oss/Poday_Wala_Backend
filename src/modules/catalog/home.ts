/**
 * Customer home feed - OWNER: CATALOG. GET /api/v1/home (optionalAuth).
 *
 * Single-vendor (docs/SINGLE_VENDOR_PLAN.md §3.4): Poday Wala is the only seller and service provider.
 * Every section is honest about why an item is there:
 *   - banners: active HomeBanner rows (audience ALL / CUSTOMER, in their date window, for the city or
 *     all cities); `isSponsored` is always false (there are no paid placements);
 *   - popularServices: services most requested in projects (last 90 days), then catalogue order, each with
 *     its indicative Poday Wala price from the rate cards (null = "Price on quotation");
 *   - recommendedProducts: purchasable products - featured, best-selling, best-rated, newest. Not personalised;
 *   - plantSections: the level-2 sections of the plants category that have purchasable products, with counts
 *     and an image key ("Shop plants");
 *   - reviews: recent PUBLISHED 4-5 star reviews of products and of Poday Wala's service (author first
 *     name + area only);
 *   - ai.introAvailable: whether the signed-in user can still claim the free intro AI design
 *     (null when signed out).
 */
import { prisma, type CityStatus } from '../../lib/db';
import { badRequest } from '../../lib/errors';
import { findHouseUserId } from '../../lib/house';
import type { LocationFilter } from '../locations/service';
import { reviewInclude, toReviewDTO, type ReviewDTO } from '../reviews/dto';
import { listCategories, listSubcategories, toServiceDTOs } from './categories';
import { publicMediaUrl, serviceInclude, type CategoryDTO, type ProductCardDTO, type ServiceDTO, type SubcategoryDTO } from './dto';
import { listProducts } from './products';
import { publicSupplierWhere } from './purchasable';

/** Slug of the plants category whose sections are shown as "Shop plants". */
export const PLANTS_CATEGORY_SLUG = 'plants-soft-landscaping';

export interface HomeBannerDTO {
  id: string;
  title: string;
  subtitle: string | null;
  /** Uploaded banner image (public), else null. */
  imageUrl: string | null;
  /** Frontend photo key used when there is no uploaded image. */
  imageKey: string | null;
  ctaLabel: string | null;
  /** In-app route (always starts with "/"), else null. */
  ctaRoute: string | null;
  /** Always false (single-vendor: no paid placements). Kept for compatibility. */
  isSponsored: boolean;
}

export interface HomeFeedDTO {
  /** The city the feed was built for (query cityId, else the signed-in user's city), or null = all cities. */
  city: { id: string; name: string; slug: string; status: CityStatus; isPilot: boolean } | null;
  banners: HomeBannerDTO[];
  categories: CategoryDTO[];
  popularServices: ServiceDTO[];
  recommendedProducts: ProductCardDTO[];
  /** Level-2 plant sections with purchasable products (SubcategoryDTO: counts.products, imageKey, children). */
  plantSections: SubcategoryDTO[];
  reviews: ReviewDTO[];
  ai: { introAvailable: boolean | null };
}

const PRODUCTS_LIMIT = 10;
const SERVICES_LIMIT = 8;
const PLANT_SECTIONS_LIMIT = 12;
const REVIEWS_LIMIT = 6;
const POPULARITY_WINDOW_DAYS = 90;

// -----------------------------------------------------------------------------------------------------
// Sections
// -----------------------------------------------------------------------------------------------------

async function homeBanners(cityId: string | null, now: Date): Promise<HomeBannerDTO[]> {
  const rows = await prisma.homeBanner.findMany({
    where: {
      active: true,
      audience: { in: ['ALL', 'CUSTOMER'] },
      AND: [
        { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
        { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        { OR: [{ cityId: null }, ...(cityId ? [{ cityId }] : [])] },
      ],
    },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
    take: 10,
    include: { imageMedia: { select: { storageKey: true, visibility: true } } },
  });
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    subtitle: row.subtitle,
    imageUrl: publicMediaUrl(row.imageMedia),
    imageKey: row.imageKey,
    ctaLabel: row.ctaRoute && row.ctaRoute.startsWith('/') ? row.ctaLabel : null,
    ctaRoute: row.ctaRoute && row.ctaRoute.startsWith('/') && !row.ctaRoute.startsWith('//') ? row.ctaRoute : null,
    isSponsored: false,
  }));
}

async function popularServices(location: LocationFilter | null, now: Date): Promise<ServiceDTO[]> {
  const since = new Date(now.getTime() - POPULARITY_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const [demandRows, services] = await Promise.all([
    prisma.projectService.groupBy({
      by: ['serviceId'],
      where: {
        createdAt: { gte: since },
        project: { status: { notIn: ['DRAFT', 'CANCELLED'] }, ...(location ? { cityId: location.cityId } : {}) },
      },
      _count: { _all: true },
    }),
    prisma.service.findMany({ where: { active: true, category: { active: true } }, include: serviceInclude }),
  ]);
  const demand = new Map(demandRows.map((row) => [row.serviceId, row._count._all]));
  const picked = services
    .sort(
      (a, b) =>
        (demand.get(b.id) ?? 0) - (demand.get(a.id) ?? 0) ||
        a.sortOrder - b.sortOrder ||
        a.category.sortOrder - b.category.sortOrder ||
        a.name.localeCompare(b.name),
    )
    .slice(0, SERVICES_LIMIT);
  return toServiceDTOs(picked, location);
}

async function plantSections(location: LocationFilter | null): Promise<SubcategoryDTO[]> {
  const category = await prisma.category.findFirst({ where: { slug: PLANTS_CATEGORY_SLUG, active: true }, select: { id: true } });
  if (!category) return [];
  const sections = await listSubcategories({ categoryId: category.id, topLevel: true, location, page: 1, pageSize: 100 });
  return sections.items.filter((section) => section.counts.products > 0).slice(0, PLANT_SECTIONS_LIMIT);
}

/** The house team profile id, read-only (null when the house records do not exist yet). */
async function houseTeamProfileId(): Promise<string | null> {
  const userId = await findHouseUserId();
  if (!userId) return null;
  return (await prisma.professionalProfile.findUnique({ where: { userId }, select: { id: true } }))?.id ?? null;
}

async function recentGoodReviews(): Promise<ReviewDTO[]> {
  const teamId = await houseTeamProfileId();
  const rows = await prisma.review.findMany({
    where: {
      status: 'PUBLISHED',
      rating: { gte: 4 },
      body: { not: null },
      OR: [
        // Reviews of Poday Wala's service (booking reviews of the house team).
        ...(teamId ? [{ targetType: 'PROFESSIONAL' as const, professionalId: teamId }] : []),
        { targetType: 'PRODUCT', product: { status: 'ACTIVE', supplier: publicSupplierWhere } },
      ],
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: REVIEWS_LIMIT,
    include: reviewInclude,
  });
  return rows.map(toReviewDTO);
}

/**
 * Whether the user can still claim the free INTRO AI package (once per user by default). Reads the AI
 * slice's records: AiCreditTxn GRANT_INTRO rows and COMPLETED AiPurchase rows of the INTRO package.
 */
export async function isAiIntroAvailable(userId: string): Promise<boolean> {
  const intro = await prisma.aiPackage.findUnique({ where: { code: 'INTRO' }, select: { id: true, active: true, price: true, perUserLimit: true } });
  if (!intro || !intro.active || intro.price !== 0) return false;
  const limit = intro.perUserLimit ?? 1;
  const [grants, purchases] = await Promise.all([
    prisma.aiCreditTxn.count({ where: { userId, kind: 'GRANT_INTRO' } }),
    prisma.aiPurchase.count({ where: { userId, aiPackageId: intro.id, status: 'COMPLETED' } }),
  ]);
  return Math.max(grants, purchases) < limit;
}

// -----------------------------------------------------------------------------------------------------
// Feed
// -----------------------------------------------------------------------------------------------------

/** Builds the home feed for a city (query → user's city → all cities). */
export async function getHomeFeed(options: { cityId?: string; userId: string | null }): Promise<HomeFeedDTO> {
  const now = new Date();
  let cityId = options.cityId ?? null;
  if (!cityId && options.userId) {
    const user = await prisma.user.findUnique({ where: { id: options.userId }, select: { cityId: true } });
    cityId = user?.cityId ?? null;
  }
  const city = cityId
    ? await prisma.city.findUnique({ where: { id: cityId }, select: { id: true, name: true, slug: true, status: true, isPilot: true } })
    : null;
  if (options.cityId && !city) throw badRequest('We could not find this city.', { fields: { cityId: 'Unknown city.' } });
  const location: LocationFilter | null = city ? { cityId: city.id, areaId: null } : null;

  const [banners, categories, services, products, sections, reviews, introAvailable] = await Promise.all([
    homeBanners(city?.id ?? null, now),
    listCategories({ location, compact: true }),
    popularServices(location, now),
    listProducts({ search: null, location, sort: 'relevance', page: 1, pageSize: PRODUCTS_LIMIT }),
    plantSections(location),
    recentGoodReviews(),
    options.userId ? isAiIntroAvailable(options.userId) : Promise.resolve(null),
  ]);

  return {
    city,
    banners,
    categories: categories.items,
    popularServices: services,
    recommendedProducts: products.items,
    plantSections: sections,
    reviews,
    ai: { introAvailable },
  };
}
