/**
 * Location DTOs - OWNER: CATALOG. Shapes match the city/area entries of GET /api/v1/meta/config.
 */
import type { Area, City, CityStatus, Province } from '../../lib/db';

/** A province / territory. */
export interface ProvinceDTO {
  id: string;
  name: string;
  /** ICT, PB, SD, KP, BA, GB, AJK */
  code: string;
  /** Cities of this province that are listed publicly (ACTIVE + COMING_SOON). */
  cityCount: number;
}

/** A city (ACTIVE = we operate there; COMING_SOON = not yet; INACTIVE = not served). */
export interface CityDTO {
  id: string;
  name: string;
  slug: string;
  status: CityStatus;
  isPilot: boolean;
  lat: number | null;
  lng: number | null;
  province: { id: string; name: string; code: string };
  /** Active areas (sectors / localities / housing societies) of the city. */
  areaCount: number;
}

/** A locality, sector or housing society inside a city. */
export interface AreaDTO {
  id: string;
  cityId: string;
  name: string;
  slug: string;
  lat: number | null;
  lng: number | null;
}

/** Minimal city reference embedded in other DTOs. */
export interface CityRefDTO {
  id: string;
  name: string;
  slug: string;
}

/** Minimal area reference embedded in other DTOs. */
export interface AreaRefDTO {
  id: string;
  name: string;
  slug: string;
}

export function toProvinceDTO(province: Pick<Province, 'id' | 'name' | 'code'>, cityCount: number): ProvinceDTO {
  return { id: province.id, name: province.name, code: province.code, cityCount };
}

export type CityWithProvince = City & { province: Pick<Province, 'id' | 'name' | 'code'>; _count: { areas: number } };

export function toCityDTO(city: CityWithProvince): CityDTO {
  return {
    id: city.id,
    name: city.name,
    slug: city.slug,
    status: city.status,
    isPilot: city.isPilot,
    lat: city.lat,
    lng: city.lng,
    province: { id: city.province.id, name: city.province.name, code: city.province.code },
    areaCount: city._count.areas,
  };
}

export function toAreaDTO(area: Pick<Area, 'id' | 'cityId' | 'name' | 'slug' | 'lat' | 'lng'>): AreaDTO {
  return { id: area.id, cityId: area.cityId, name: area.name, slug: area.slug, lat: area.lat, lng: area.lng };
}

export function toCityRef(city: Pick<City, 'id' | 'name' | 'slug'>): CityRefDTO {
  return { id: city.id, name: city.name, slug: city.slug };
}

export function toAreaRef(area: Pick<Area, 'id' | 'name' | 'slug'>): AreaRefDTO {
  return { id: area.id, name: area.name, slug: area.slug };
}
