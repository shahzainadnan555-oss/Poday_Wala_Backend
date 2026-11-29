/**
 * Public app configuration - OWNER: FOUNDATION.
 *
 * Feature detection reads provider variables that the owning slices parse in their own config.ts:
 *   Google client IDs (AUTH): GOOGLE_WEB_CLIENT_ID, GOOGLE_ANDROID_CLIENT_ID, GOOGLE_IOS_CLIENT_ID
 *   OpenAI (AI): OPENAI_API_KEY
 * If a slice renames those variables it must update featureFlags()/googleClientIds() here (additive edit).
 * Only PUBLIC values are exposed (Google client IDs are public by design; no secrets).
 */
import { env, readEnvSource } from '../../config/env';
import { prisma, type CityStatus } from '../../lib/db';
import { getHouse } from '../../lib/house';
import { logger } from '../../lib/logger';
import { getSetting } from '../../lib/settings';
import { getPaymentMethodAvailability, type PaymentMethodOption } from '../payments/availability';

/** Area inside a city (sector / locality / housing society). */
export interface ConfigAreaDTO {
  id: string;
  name: string;
  slug: string;
  lat: number | null;
  lng: number | null;
}

/** City entry of the app config. */
export interface ConfigCityDTO {
  id: string;
  name: string;
  slug: string;
  status: CityStatus;
  isPilot: boolean;
  lat: number | null;
  lng: number | null;
  province: { id: string; name: string; code: string };
  areas: ConfigAreaDTO[];
}

/** GET /api/v1/meta/config */
export interface AppConfigDTO {
  country: 'PK';
  currency: 'PKR';
  timezone: 'Asia/Karachi';
  /** ACTIVE (pilot) cities first, then COMING_SOON. */
  cities: ConfigCityDTO[];
  paymentMethods: PaymentMethodOption[];
  features: {
    googleSignIn: boolean;
    aiDesigner: boolean;
    smsLive: boolean;
    emailLive: boolean;
    paymentSimulator: boolean;
    aiSimulator: boolean;
  };
  googleClientIds: { web: string | null; android: string | null; ios: string | null };
  support: { phone: string | null; email: string | null };
  /** Single-vendor: Poday Wala's own contact details (settings `support.*` / `business.*`; empty = null). */
  business: { name: string; supportPhone: string | null; supportEmail: string | null; whatsapp: string | null; address: string | null };
  /**
   * Internal ids of the house store (owns every product) and house team (every quotation / booking), so the
   * app can filter reviews. null only when the reference data is missing. Never show them as third parties.
   */
  house: { storeId: string; teamProfileId: string } | null;
  /** Service settings: the target time for a quotation ("usually within N hours"). */
  services: { quoteTargetHours: number };
}

async function houseIds(): Promise<AppConfigDTO['house']> {
  try {
    const house = await getHouse();
    return { storeId: house.storeId, teamProfileId: house.teamProfileId };
  } catch (error) {
    logger.warn({ err: error }, 'meta/config: house records are not available');
    return null;
  }
}

/** Public Google OAuth client IDs (null when not configured). */
export function googleClientIds(): AppConfigDTO['googleClientIds'] {
  const source = readEnvSource();
  return {
    web: source.GOOGLE_WEB_CLIENT_ID ?? null,
    android: source.GOOGLE_ANDROID_CLIENT_ID ?? null,
    ios: source.GOOGLE_IOS_CLIENT_ID ?? null,
  };
}

/** Feature switches derived from configuration (simulators are never on in production). */
export function featureFlags(): AppConfigDTO['features'] {
  const source = readEnvSource();
  const google = googleClientIds();
  return {
    googleSignIn: Boolean(google.web || google.android || google.ios),
    aiDesigner: Boolean(source.OPENAI_API_KEY) || env.aiSimulator,
    smsLive: env.SMS_PROVIDER !== 'console',
    emailLive: env.EMAIL_PROVIDER !== 'console',
    paymentSimulator: env.paymentSimulator,
    aiSimulator: env.aiSimulator,
  };
}

const STATUS_ORDER: Record<CityStatus, number> = { ACTIVE: 0, COMING_SOON: 1, INACTIVE: 2 };

/** Builds the public app configuration. */
export async function getAppConfig(): Promise<AppConfigDTO> {
  const [cities, paymentMethods, supportPhone, supportEmail, whatsapp, address, quoteTargetHours, house] = await Promise.all([
    prisma.city.findMany({
      where: { status: { in: ['ACTIVE', 'COMING_SOON'] } },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: {
        province: { select: { id: true, name: true, code: true } },
        areas: {
          // Only the hand-picked areas (sortOrder < 1000): the ~5,000 OpenStreetMap localities are loaded per city
          // from /locations/cities/:id/areas - keeping this config small for app start-up on mobile data.
          where: { active: true, sortOrder: { lt: 1000 } },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          select: { id: true, name: true, slug: true, lat: true, lng: true },
        },
      },
    }),
    getPaymentMethodAvailability(),
    getSetting('support.phone'),
    getSetting('support.email'),
    getSetting('business.whatsapp'),
    getSetting('business.address'),
    getSetting('services.quoteTargetHours'),
    houseIds(),
  ]);

  const sortedCities = [...cities].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);

  return {
    country: 'PK',
    currency: 'PKR',
    timezone: 'Asia/Karachi',
    cities: sortedCities.map((city) => ({
      id: city.id,
      name: city.name,
      slug: city.slug,
      status: city.status,
      isPilot: city.isPilot,
      lat: city.lat,
      lng: city.lng,
      province: city.province,
      areas: city.areas,
    })),
    paymentMethods,
    features: featureFlags(),
    googleClientIds: googleClientIds(),
    support: { phone: supportPhone || null, email: supportEmail || null },
    business: {
      name: 'Poday Wala',
      supportPhone: supportPhone || null,
      supportEmail: supportEmail || null,
      whatsapp: whatsapp || null,
      address: address || null,
    },
    house,
    services: { quoteTargetHours },
  };
}
