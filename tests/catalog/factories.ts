/**
 * CATALOG test factories (bookings, orders, sponsored listings, banners, media, offerings, reviews).
 * Shared by tests/catalog, tests/reviews and tests/locations. Requires resetDb() first.
 */
import { randomBytes } from 'node:crypto';

import {
  prisma,
  type BookingStatus,
  type MediaKind,
  type MediaVisibility,
  type OrderStatus,
  type Placement,
  type PricingType,
  type Product,
  type ReviewStatus,
  type ReviewTarget,
  type SponsoredStatus,
  type SponsoredTarget,
} from '../../src/lib/db';
import { generateRef } from '../../src/lib/refs';
import { getCity, uniqueSuffix } from '../helpers';

const DAY = 24 * 60 * 60 * 1000;

/** A MediaAsset row (no stored file is needed: DTOs only build URLs). */
export async function createMedia(ownerUserId: string, kind: MediaKind, visibility: MediaVisibility = 'PUBLIC') {
  return prisma.mediaAsset.create({
    data: {
      ownerUserId,
      kind,
      visibility,
      storageKey: `${randomBytes(16).toString('hex')}.jpg`,
      mimeType: 'image/jpeg',
      size: 1234,
      width: 800,
      height: 600,
      sha256: randomBytes(32).toString('hex'),
    },
  });
}

/** Adds a product image (public by default). */
export async function addProductImage(product: Product, ownerUserId: string, visibility: MediaVisibility = 'PUBLIC') {
  const media = await createMedia(ownerUserId, 'PRODUCT_IMAGE', visibility);
  await prisma.productImage.create({ data: { productId: product.id, mediaId: media.id, sortOrder: 0, alt: 'Photo' } });
  return media;
}

/** A sponsored listing, live now by default. */
export async function createSponsoredListing(options: {
  ownerUserId: string;
  targetType: SponsoredTarget;
  targetId: string;
  placement: Placement;
  categoryId?: string | null;
  status?: SponsoredStatus;
  startsAt?: Date;
  endsAt?: Date;
}) {
  const now = Date.now();
  return prisma.sponsoredListing.create({
    data: {
      ownerUserId: options.ownerUserId,
      targetType: options.targetType,
      productId: options.targetType === 'PRODUCT' ? options.targetId : null,
      supplierId: options.targetType === 'SUPPLIER' ? options.targetId : null,
      professionalId: options.targetType === 'PROFESSIONAL' ? options.targetId : null,
      placement: options.placement,
      categoryId: options.categoryId ?? null,
      startsAt: options.startsAt ?? new Date(now - DAY),
      endsAt: options.endsAt ?? new Date(now + 7 * DAY),
      price: 5000,
      status: options.status ?? 'ACTIVE',
    },
  });
}

/** A professional's offering of a seeded service (by slug). */
export async function addOffering(professionalId: string, serviceSlug: string, pricingType: PricingType = 'STARTING_FROM', price: number | null = 100) {
  const service = await prisma.service.findUniqueOrThrow({ where: { slug: serviceSlug } });
  return prisma.professionalService.create({
    data: {
      professionalId,
      serviceId: service.id,
      pricingType,
      price: pricingType === 'QUOTE_ONLY' ? null : price,
      unitId: pricingType === 'QUOTE_ONLY' ? null : service.defaultUnitId,
      description: 'Test offering',
    },
  });
}

/** A project + booking between a customer and a professional (status COMPLETED by default). */
export async function createBooking(options: { customerId: string; professionalId: string; status?: BookingStatus; citySlug?: string; areaId?: string | null }) {
  const city = await getCity(options.citySlug ?? 'islamabad');
  const status = options.status ?? 'COMPLETED';
  const project = await prisma.project.create({
    data: {
      ref: generateRef('PRJ'),
      customerId: options.customerId,
      title: `Test project ${uniqueSuffix()}`,
      cityId: city.id,
      areaId: options.areaId ?? null,
      status: status === 'COMPLETED' ? 'COMPLETED' : 'IN_PROGRESS',
    },
  });
  return prisma.booking.create({
    data: {
      ref: generateRef('BKG'),
      projectId: project.id,
      customerId: options.customerId,
      professionalId: options.professionalId,
      totalAmount: 50_000,
      commissionRateBps: 1000,
      paymentPlan: 'FULL_UPFRONT',
      status,
      completedAt: status === 'COMPLETED' ? new Date() : null,
    },
  });
}

/** A checkout group + one supplier order with the given products (status DELIVERED by default). */
export async function createOrder(options: { customerId: string; supplierId: string; products: Product[]; status?: OrderStatus; addressId?: string | null }) {
  const city = await getCity('islamabad');
  const subtotal = options.products.reduce((sum, product) => sum + product.price, 0);
  const group = await prisma.orderGroup.create({
    data: {
      ref: generateRef('CHK'),
      customerId: options.customerId,
      addressId: options.addressId ?? null,
      addressSnapshot: { line1: 'House 1', city: 'Islamabad' },
      cityId: city.id,
      subtotal,
      deliveryTotal: 0,
      total: subtotal,
      status: 'PAID',
      paidAt: new Date(),
    },
  });
  const status = options.status ?? 'DELIVERED';
  return prisma.order.create({
    data: {
      ref: generateRef('ORD'),
      groupId: group.id,
      supplierId: options.supplierId,
      customerId: options.customerId,
      subtotal,
      deliveryFee: 0,
      total: subtotal,
      commissionRateBps: 700,
      status,
      deliveredAt: status === 'DELIVERED' || status === 'COMPLETED' ? new Date() : null,
      items: {
        create: options.products.map((product) => ({
          productId: product.id,
          productName: product.name,
          unitLabel: 'Per piece',
          unitPrice: product.price,
          quantity: 1,
          lineTotal: product.price,
        })),
      },
    },
    include: { items: true },
  });
}

/** A review row written directly (for read-side tests). */
export async function createReviewRow(options: {
  authorUserId: string;
  targetType: ReviewTarget;
  targetId: string;
  rating: number;
  status?: ReviewStatus;
  body?: string | null;
  createdAt?: Date;
  bookingId?: string | null;
  orderId?: string | null;
}) {
  return prisma.review.create({
    data: {
      authorUserId: options.authorUserId,
      targetType: options.targetType,
      professionalId: options.targetType === 'PROFESSIONAL' ? options.targetId : null,
      supplierId: options.targetType === 'SUPPLIER' ? options.targetId : null,
      productId: options.targetType === 'PRODUCT' ? options.targetId : null,
      bookingId: options.bookingId ?? null,
      orderId: options.orderId ?? null,
      rating: options.rating,
      title: 'Test review',
      body: options.body === undefined ? 'A genuinely useful test review body.' : options.body,
      status: options.status ?? 'PUBLISHED',
      ...(options.createdAt ? { createdAt: options.createdAt } : {}),
    },
  });
}

/** A home banner (active, all audiences, all cities by default). */
export async function createBanner(options: {
  title?: string;
  active?: boolean;
  audience?: 'ALL' | 'CUSTOMER' | 'PROFESSIONAL' | 'SUPPLIER';
  cityId?: string | null;
  startsAt?: Date | null;
  endsAt?: Date | null;
  isSponsored?: boolean;
  ctaRoute?: string | null;
  sortOrder?: number;
}) {
  return prisma.homeBanner.create({
    data: {
      title: options.title ?? `Banner ${uniqueSuffix()}`,
      subtitle: 'Subtitle',
      imageKey: 'hero.garden',
      ctaLabel: 'Open',
      ctaRoute: options.ctaRoute === undefined ? '/design/new' : options.ctaRoute,
      audience: options.audience ?? 'ALL',
      cityId: options.cityId ?? null,
      sortOrder: options.sortOrder ?? 0,
      active: options.active ?? true,
      startsAt: options.startsAt ?? null,
      endsAt: options.endsAt ?? null,
      isSponsored: options.isSponsored ?? false,
    },
  });
}

export const days = (n: number): number => n * DAY;
