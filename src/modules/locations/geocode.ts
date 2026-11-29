/**
 * "Use my location" address autofill - OWNER: CATALOG (owner decision 2026-11-25).
 *
 * POST /api/v1/locations/resolve { lat, lng, hints? } → ResolvedAddressDTO: the city, area, street (line1),
 * block / sector (line2) and postal code for a GPS point, matched to Poday Wala's own cities and areas.
 *
 * Where the address text comes from:
 *   - `hints` = the phone's own reverse geocoder result (iOS / Android, free) when the app sends it;
 *   - otherwise OpenStreetMap Nominatim (free; usage policy: max 1 request / second, identify the app, cache).
 *     Results are cached in memory by ~11 m grid cell. Data © OpenStreetMap contributors (ODbL).
 * Matching: the city by name (then the nearest known city within 60 km); the area by name (exact, then the longest
 * area name that starts the locality, e.g. "G-9" for "G-9/3"), then the nearest area within 1.5 km.
 */
import { prisma } from '../../lib/db';
import { badRequest } from '../../lib/errors';
import { logger } from '../../lib/logger';

export interface AddressHints {
  name?: string | null;
  streetNumber?: string | null;
  street?: string | null;
  district?: string | null;
  subregion?: string | null;
  city?: string | null;
  region?: string | null;
  postalCode?: string | null;
}

export interface ResolvedAddressDTO {
  lat: number;
  lng: number;
  cityId: string | null;
  cityName: string | null;
  /** ACTIVE / COMING_SOON / INACTIVE (null = no city matched). */
  cityStatus: string | null;
  areaId: string | null;
  areaName: string | null;
  /** House number and street, e.g. "House 12, Street 5" / "Jinnah Avenue". */
  line1: string | null;
  /** Block / sector / neighbourhood when it is more precise than the area, e.g. "G-9/3". */
  line2: string | null;
  postalCode: string | null;
  /** The full address text that was matched (for display). */
  formatted: string | null;
  source: 'device' | 'openstreetmap' | 'none';
}

const PK = { minLat: 23.5, maxLat: 37.2, minLng: 60.8, maxLng: 77.9 };
const NOMINATIM = 'https://nominatim.openstreetmap.org/reverse';
const USER_AGENT = 'PodayWala-App/1.0 (address autofill)';

/** "G-9/3" → "g93", "DHA Phase-2" → "dhaphase2". */
export function normalizePlace(value: string | null | undefined): string {
  return (value ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\b(cantonment)\b/g, 'cantt')
    .replace(/[^a-z0-9]/g, '');
}

function km(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const x = (((b.lng - a.lng) * Math.PI) / 180) * Math.cos((((a.lat + b.lat) / 2) * Math.PI) / 180);
  const y = ((b.lat - a.lat) * Math.PI) / 180;
  return Math.sqrt(x * x + y * y) * 6371;
}

// --------------------------------------------------------------------------------------------------
// OpenStreetMap Nominatim (throttled to 1 request / second, cached)
// --------------------------------------------------------------------------------------------------

type OsmAddress = Record<string, string | undefined>;
const cache = new Map<string, { address: OsmAddress; display: string | null } | null>();
const CACHE_MAX = 5000;
let queue: Promise<unknown> = Promise.resolve();
let lastCall = 0;

async function nominatim(lat: number, lng: number): Promise<{ address: OsmAddress; display: string | null } | null> {
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  if (cache.has(key)) return cache.get(key) ?? null;
  const run = queue.then(async () => {
    const wait = 1100 - (Date.now() - lastCall);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    lastCall = Date.now();
    const url = `${NOMINATIM}?format=jsonv2&addressdetails=1&zoom=18&accept-language=en&lat=${lat}&lon=${lng}`;
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`);
      const body = (await res.json()) as { address?: OsmAddress; display_name?: string };
      return body.address ? { address: body.address, display: body.display_name ?? null } : null;
    } catch (error) {
      logger.warn({ err: error }, 'Reverse geocoding failed');
      return undefined; // not cached - a later try may work
    }
  });
  queue = run.catch(() => undefined);
  const result = await run;
  if (result === undefined) return null;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(key, result);
  return result;
}

// --------------------------------------------------------------------------------------------------
// Matching to our cities and areas
// --------------------------------------------------------------------------------------------------

function firstText(...values: Array<string | null | undefined>): string | null {
  for (const value of values) if (value && value.trim()) return value.trim();
  return null;
}

/** Resolves a GPS point to an address of one of our cities (see the file header). */
export async function resolveAddress(lat: number, lng: number, hints: AddressHints | null): Promise<ResolvedAddressDTO> {
  if (!(lat >= PK.minLat && lat <= PK.maxLat && lng >= PK.minLng && lng <= PK.maxLng)) {
    throw badRequest('This location is outside Pakistan. Poday Wala serves addresses in Pakistan only.', { reason: 'OUTSIDE_PAKISTAN' });
  }
  const hasHints = !!hints && Object.values(hints).some((v) => typeof v === 'string' && v.trim());
  const osm = hasHints ? null : await nominatim(lat, lng);
  const a: OsmAddress = osm?.address ?? {};

  // Candidate names, most specific first.
  const localityNames = hasHints
    ? [hints?.district, hints?.name, hints?.subregion]
    : [a.neighbourhood, a.residential, a.quarter, a.suburb, a.city_district, a.hamlet, a.village];
  const cityNames = hasHints
    ? [hints?.city, hints?.subregion, hints?.district]
    : [a.city, a.town, a.municipality, a.village, a.county, a.state_district];

  const cities = await prisma.city.findMany({
    where: { status: { not: 'INACTIVE' } },
    select: { id: true, name: true, slug: true, status: true, lat: true, lng: true },
  });
  const point = { lat, lng };
  const byName = new Map(cities.map((c) => [normalizePlace(c.name), c]));
  let city = cityNames.map((n) => byName.get(normalizePlace(n))).find(Boolean) ?? null;
  if (!city) {
    const nearest = cities
      .filter((c) => c.lat !== null && c.lng !== null)
      .map((c) => ({ c, d: km(point, { lat: c.lat as number, lng: c.lng as number }) }))
      .sort((x, y) => x.d - y.d)[0];
    city = nearest && nearest.d <= 60 ? nearest.c : null;
  }

  let area: { id: string; name: string } | null = null;
  if (city) {
    const areas = await prisma.area.findMany({ where: { cityId: city.id, active: true }, select: { id: true, name: true, lat: true, lng: true } });
    const norm = areas.map((ar) => ({ ar, n: normalizePlace(ar.name) })).filter((x) => x.n.length >= 2);
    for (const name of localityNames) {
      const target = normalizePlace(name);
      if (!target) continue;
      const exact = norm.find((x) => x.n === target);
      if (exact) {
        area = exact.ar;
        break;
      }
      // Longest area name that starts the locality ("G-9" for "G-9/3"); 2-character names only when they are sectors (with a digit).
      const prefix = norm
        .filter((x) => target.startsWith(x.n) && target.length > x.n.length && (x.n.length >= 3 || /\d/.test(x.n)))
        .sort((p, q) => q.n.length - p.n.length)[0];
      if (prefix) {
        area = prefix.ar;
        break;
      }
    }
    if (!area) {
      const nearest = areas
        .filter((ar) => ar.lat !== null && ar.lng !== null)
        .map((ar) => ({ ar, d: km(point, { lat: ar.lat as number, lng: ar.lng as number }) }))
        .sort((x, y) => x.d - y.d)[0];
      if (nearest && nearest.d <= 1.5) area = nearest.ar;
    }
  }

  const street = hasHints
    ? firstText([hints?.streetNumber, hints?.street].filter(Boolean).join(' '), hints?.name)
    : firstText([a.house_number, a.road].filter(Boolean).join(' '), a.road, a.amenity, a.building);
  const locality = firstText(...localityNames);
  const line2 = locality && (!area || normalizePlace(locality) !== normalizePlace(area.name)) && normalizePlace(locality) !== normalizePlace(street) ? locality : null;
  const postal = (hasHints ? hints?.postalCode : a.postcode)?.replace(/\D/g, '') ?? '';

  return {
    lat,
    lng,
    cityId: city?.id ?? null,
    cityName: city?.name ?? null,
    cityStatus: city?.status ?? null,
    areaId: area?.id ?? null,
    areaName: area?.name ?? null,
    line1: street,
    line2,
    postalCode: /^\d{5}$/.test(postal) ? postal : null,
    formatted: hasHints
      ? [street, hints?.district, hints?.city, hints?.postalCode].filter(Boolean).join(', ') || null
      : (osm?.display ?? null),
    source: hasHints ? 'device' : osm ? 'openstreetmap' : 'none',
  };
}
