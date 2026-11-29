/**
 * Review DTOs - OWNER: CATALOG.
 *
 * Single-vendor (docs/SINGLE_VENDOR_PLAN.md §1.5): reviews are of a Poday Wala PRODUCT or of Poday Wala's
 * SERVICE. Internally a service review keeps targetType PROFESSIONAL with professionalId = the house team;
 * it is presented as `target = { type: 'SERVICE', name: 'Poday Wala', services: [...] }` - never as a person.
 *
 * Reviewer privacy: only the author's FIRST name and a coarse location
 * (area of the job / delivery, else city) are exposed - never full names, phones, emails or addresses.
 */
import type { Prisma, ReviewStatus, ReviewTarget } from '../../lib/db';
import { publicMediaUrl } from '../catalog/dto';

/** Statuses shown publicly. FLAGGED = reported, awaiting admin moderation (stays visible until hidden). */
export const VISIBLE_REVIEW_STATUSES: readonly ReviewStatus[] = ['PUBLISHED', 'FLAGGED'];

export interface ReviewPhotoDTO {
  id: string;
  url: string;
  width: number;
  height: number;
}

/** What a review is about. SERVICE = Poday Wala's service (a completed booking); services = the job's service names. */
export interface ReviewTargetDTO {
  type: 'PRODUCT' | 'SERVICE';
  /** Product id, or the (internal) house team profile id for SERVICE. */
  id: string;
  /** Product name, or "Poday Wala" for SERVICE. */
  name: string;
  /** SERVICE: the project's service names (e.g. ["Lawn grass installation"]); PRODUCT: []. */
  services: string[];
}

/** The brand name every service review (and reply) is shown under. */
export const BRAND_NAME = 'Poday Wala';

export interface ReviewDTO {
  id: string;
  /** Raw internal target type (PROFESSIONAL = a service review). Prefer `target.type`. */
  targetType: ReviewTarget;
  target: ReviewTargetDTO;
  /** 1-5 */
  rating: number;
  title: string | null;
  body: string | null;
  photos: ReviewPhotoDTO[];
  author: {
    /** First name only (privacy). */
    firstName: string;
    /** Area of the reviewed job / delivery when known. */
    areaName: string | null;
    cityName: string | null;
  };
  /** Public reply from Poday Wala (once); `authorName` is always "Poday Wala". */
  response: { body: string; respondedAt: string; authorName: string } | null;
  /** Linked to a completed Poday Wala booking or a delivered order. */
  isVerifiedPurchase: boolean;
  /** Sample review from the demo seed - show a "Sample" label. */
  isDemo: boolean;
  /** ISO-8601 UTC */
  createdAt: string;
}

export const reviewInclude = {
  author: { select: { name: true, city: { select: { name: true } } } },
  professional: { select: { id: true, displayName: true } },
  supplier: { select: { id: true, businessName: true } },
  product: { select: { id: true, name: true } },
  booking: {
    select: {
      project: {
        select: {
          area: { select: { name: true } },
          city: { select: { name: true } },
          services: { select: { service: { select: { name: true, sortOrder: true } } } },
        },
      },
    },
  },
  order: { select: { group: { select: { city: { select: { name: true } }, address: { select: { area: { select: { name: true } } } } } } } },
  photos: {
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    select: { media: { select: { id: true, storageKey: true, visibility: true, width: true, height: true, ownerUserId: true } } },
  },
} satisfies Prisma.ReviewInclude;
export type ReviewRow = Prisma.ReviewGetPayload<{ include: typeof reviewInclude }>;

/** "Ayesha Khan" → "Ayesha"; empty → "Customer". */
export function firstNameOf(name: string | null | undefined): string {
  const first = (name ?? '').trim().split(/\s+/)[0] ?? '';
  return first ? first.slice(0, 40) : 'Customer';
}

function targetOf(review: ReviewRow): ReviewTargetDTO {
  if (review.targetType === 'PRODUCT') {
    return { type: 'PRODUCT', id: review.product?.id ?? review.productId ?? '', name: review.product?.name ?? '', services: [] };
  }
  // PROFESSIONAL (service review) - and legacy SUPPLIER rows, which are never listed publicly - are Poday Wala.
  const services = [...(review.booking?.project.services ?? [])]
    .sort((a, b) => a.service.sortOrder - b.service.sortOrder || a.service.name.localeCompare(b.service.name))
    .map((row) => row.service.name);
  return { type: 'SERVICE', id: review.professionalId ?? review.supplierId ?? '', name: BRAND_NAME, services };
}

export function toReviewDTO(review: ReviewRow): ReviewDTO {
  const bookingProject = review.booking?.project ?? null;
  const orderGroup = review.order?.group ?? null;
  const areaName = bookingProject?.area?.name ?? orderGroup?.address?.area?.name ?? null;
  const cityName = bookingProject?.city.name ?? orderGroup?.city.name ?? review.author.city?.name ?? null;
  const photos: ReviewPhotoDTO[] = [];
  for (const photo of review.photos) {
    // Only the author's own public uploads are shown.
    if (photo.media.ownerUserId !== review.authorUserId) continue;
    const url = publicMediaUrl(photo.media);
    if (url) photos.push({ id: photo.media.id, url, width: photo.media.width, height: photo.media.height });
  }
  return {
    id: review.id,
    targetType: review.targetType,
    target: targetOf(review),
    rating: review.rating,
    title: review.title,
    body: review.body,
    photos,
    author: { firstName: firstNameOf(review.author.name), areaName, cityName },
    response:
      review.responseBody && review.respondedAt
        ? { body: review.responseBody, respondedAt: review.respondedAt.toISOString(), authorName: BRAND_NAME }
        : null,
    isVerifiedPurchase: review.bookingId !== null || review.orderId !== null,
    isDemo: review.isDemo,
    createdAt: review.createdAt.toISOString(),
  };
}
