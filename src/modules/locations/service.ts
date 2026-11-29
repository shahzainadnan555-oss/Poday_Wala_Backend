/**
 * Locations service - OWNER: CATALOG. Provinces, cities and areas (Pakistan only, seeded reference data).
 */
import { prisma, type CityStatus, type Prisma } from '../../lib/db';
import { badRequest, notFound } from '../../lib/errors';
import { paginated, pageArgs, type Paginated } from '../../lib/http';
import { toAreaDTO, toCityDTO, toProvinceDTO, type AreaDTO, type CityDTO, type ProvinceDTO } from './dto';
import { isUuid } from './schemas';

/** Statuses listed publicly when no `status` filter is given. */
export const PUBLIC_CITY_STATUSES: readonly CityStatus[] = ['ACTIVE', 'COMING_SOON'];

const cityInclude = {
  province: { select: { id: true, name: true, code: true } },
  _count: { select: { areas: { where: { active: true } } } },
} satisfies Prisma.CityInclude;

const STATUS_ORDER: Record<CityStatus, number> = { ACTIVE: 0, COMING_SOON: 1, INACTIVE: 2 };

export async function listProvinces(query: { page: number; pageSize: number }): Promise<Paginated<ProvinceDTO>> {
  const [rows, total] = await Promise.all([
    prisma.province.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      ...pageArgs(query),
      include: { _count: { select: { cities: { where: { status: { in: [...PUBLIC_CITY_STATUSES] } } } } } },
    }),
    prisma.province.count(),
  ]);
  return paginated(
    rows.map((row) => toProvinceDTO(row, row._count.cities)),
    total,
    query,
  );
}

export interface CityListQuery {
  page: number;
  pageSize: number;
  status?: CityStatus[];
  provinceId?: string;
  q?: string;
}

/** Cities ordered ACTIVE first (pilot cities), then COMING_SOON, then by sortOrder and name. */
export async function listCities(query: CityListQuery): Promise<Paginated<CityDTO>> {
  const where: Prisma.CityWhereInput = {
    status: { in: query.status && query.status.length > 0 ? query.status : [...PUBLIC_CITY_STATUSES] },
    ...(query.provinceId ? { provinceId: query.provinceId } : {}),
    ...(query.q ? { name: { contains: query.q, mode: 'insensitive' } } : {}),
  };
  // Cities are a small table (tens of rows): sort in memory so ACTIVE cities always come first.
  const rows = await prisma.city.findMany({ where, include: cityInclude, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] });
  const sorted = [...rows].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);
  const { skip, take } = pageArgs(query);
  return paginated(sorted.slice(skip, skip + take).map(toCityDTO), sorted.length, query);
}

/** One city by id or slug (any status). 404 when unknown. */
export async function getCity(idOrSlug: string): Promise<CityDTO> {
  const city = await prisma.city.findUnique({
    where: isUuid(idOrSlug) ? { id: idOrSlug } : { slug: idOrSlug.toLowerCase() },
    include: cityInclude,
  });
  if (!city) throw notFound('We could not find this city.');
  return toCityDTO(city);
}

/** Active areas of a city (by city id or slug), ordered by sortOrder then name. 404 when the city is unknown. */
export async function listAreas(cityIdOrSlug: string, query: { page: number; pageSize: number; q?: string }): Promise<Paginated<AreaDTO>> {
  const city = await prisma.city.findUnique({
    where: isUuid(cityIdOrSlug) ? { id: cityIdOrSlug } : { slug: cityIdOrSlug.toLowerCase() },
    select: { id: true },
  });
  if (!city) throw notFound('We could not find this city.');
  const where: Prisma.AreaWhereInput = {
    cityId: city.id,
    active: true,
    ...(query.q ? { name: { contains: query.q, mode: 'insensitive' } } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.area.findMany({ where, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], ...pageArgs(query) }),
    prisma.area.count({ where }),
  ]);
  return paginated(rows.map(toAreaDTO), total, query);
}

/** A validated location filter: a city, optionally narrowed to one of its areas. */
export interface LocationFilter {
  cityId: string;
  areaId: string | null;
}

/**
 * Validates optional `cityId` / `areaId` query filters. An area implies its city. Unknown ids → 400
 * VALIDATION_ERROR (field error), an area outside the given city → 400.
 */
export async function resolveLocationFilter(cityId?: string | null, areaId?: string | null): Promise<LocationFilter | null> {
  if (areaId) {
    const area = await prisma.area.findUnique({ where: { id: areaId }, select: { id: true, cityId: true } });
    if (!area) throw badRequest('We could not find this area.', { fields: { areaId: 'Unknown area.' } });
    if (cityId && area.cityId !== cityId) {
      throw badRequest('This area is not in the selected city.', { fields: { areaId: 'This area is not in the selected city.' } });
    }
    return { cityId: area.cityId, areaId: area.id };
  }
  if (cityId) {
    const city = await prisma.city.findUnique({ where: { id: cityId }, select: { id: true } });
    if (!city) throw badRequest('We could not find this city.', { fields: { cityId: 'Unknown city.' } });
    return { cityId: city.id, areaId: null };
  }
  return null;
}
