/**
 * Admin - marketing (permission MARKETING). OWNER: WS2. Contract: docs/api/admin.md §22.
 *
 *   GET   /banners?active&page          POST /banners          PATCH /banners/:id
 *   GET   /discount-codes?q&active&appliesTo&page   POST /discount-codes   PATCH /discount-codes/:id
 *
 * Home banners: `isSponsored` is always false (paid placements no longer exist); audience ALL | CUSTOMER.
 * Discount codes: stored uppercase and unique (409 DISCOUNT_CODE_TAKEN); appliesTo ORDERS | BOOKINGS | AI_PACKAGES.
 * PERCENT codes take `value` in whole percent (1-100, stored as basis points); FIXED codes whole PKR.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import { isPrismaError, prisma, type DiscountCode, type HomeBanner, type Prisma } from '../../lib/db';
import { AppError, badRequest, notFound } from '../../lib/errors';
import { idParamsSchema, paginate, parseBody, parseParams, parseQuery, zDateTime, zId, zQueryBoolean, zRupees } from '../../lib/http';
import { publicMediaUrl } from '../catalog/dto';
import { adminAudit, adminGuard, contains, iso, listQuery, orderBy } from './common';
import { pkStartOfDateKey } from './revenue';

/** "YYYY-MM-DD" (start of that Pakistan day) or a full ISO date-time; null clears. */
const zDate = z.union([z.iso.date().transform((day) => pkStartOfDateKey(day)), zDateTime]);
const zNullableText = (max: number) =>
  z
    .union([z.null(), z.string().trim().max(max)])
    .optional()
    .transform((value) => (value === '' ? null : value));

type Window = { startsAt: Date | null; endsAt: Date | null; active: boolean };
function windowStatus(row: Window, now = new Date()): 'ACTIVE' | 'SCHEDULED' | 'EXPIRED' | 'INACTIVE' {
  if (!row.active) return 'INACTIVE';
  if (row.endsAt && row.endsAt <= now) return 'EXPIRED';
  if (row.startsAt && row.startsAt > now) return 'SCHEDULED';
  return 'ACTIVE';
}

function assertWindow(startsAt: Date | null | undefined, endsAt: Date | null | undefined): void {
  if (startsAt && endsAt && endsAt <= startsAt) throw badRequest('The end date must be after the start date.', { fields: { endsAt: 'Must be after the start date.' } });
}

// ---------------------------------------------------------------------------------------------------
// Banners
// ---------------------------------------------------------------------------------------------------

const bannerBody = z.object({
  title: z.string().trim().min(2).max(120),
  subtitle: zNullableText(300),
  imageMediaId: zId.nullable().optional(),
  imageKey: zNullableText(100),
  ctaLabel: zNullableText(40),
  ctaRoute: z
    .union([z.null(), z.string().trim().max(200).regex(/^\/[^\s]*$/, 'Use an app route starting with "/".')])
    .optional(),
  audience: z.enum(['ALL', 'CUSTOMER']).default('ALL'),
  cityId: zId.nullable().optional(),
  sortOrder: z.number().int().min(0).max(10_000).default(0),
  active: z.boolean().default(true),
  startsAt: zDate.nullable().optional(),
  endsAt: zDate.nullable().optional(),
});
const bannerPatch = bannerBody.partial().extend({ audience: z.enum(['ALL', 'CUSTOMER']).optional(), sortOrder: z.number().int().min(0).max(10_000).optional(), active: z.boolean().optional() });

const bannerInclude = { imageMedia: { select: { storageKey: true, visibility: true } }, city: { select: { id: true, name: true } } } as const;
type BannerRow = Prisma.HomeBannerGetPayload<{ include: typeof bannerInclude }>;

export interface AdminBannerDTO {
  id: string;
  title: string;
  subtitle: string | null;
  imageMediaId: string | null;
  imageUrl: string | null;
  imageKey: string | null;
  ctaLabel: string | null;
  ctaRoute: string | null;
  audience: string;
  city: { id: string; name: string } | null;
  sortOrder: number;
  active: boolean;
  startsAt: string | null;
  endsAt: string | null;
  isSponsored: false;
  status: 'ACTIVE' | 'SCHEDULED' | 'EXPIRED' | 'INACTIVE';
  createdAt: string;
  updatedAt: string;
}

function bannerDTO(row: BannerRow): AdminBannerDTO {
  return {
    id: row.id,
    title: row.title,
    subtitle: row.subtitle,
    imageMediaId: row.imageMediaId,
    imageUrl: publicMediaUrl(row.imageMedia),
    imageKey: row.imageKey,
    ctaLabel: row.ctaLabel,
    ctaRoute: row.ctaRoute,
    audience: row.audience,
    city: row.city,
    sortOrder: row.sortOrder,
    active: row.active,
    startsAt: iso(row.startsAt),
    endsAt: iso(row.endsAt),
    isSponsored: false,
    status: windowStatus(row),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function assertBannerRefs(input: { imageMediaId?: string | null | undefined; cityId?: string | null | undefined }): Promise<void> {
  if (input.imageMediaId) {
    const media = await prisma.mediaAsset.findUnique({ where: { id: input.imageMediaId }, select: { visibility: true } });
    if (!media || media.visibility !== 'PUBLIC') throw badRequest('Choose an uploaded public image.', { fields: { imageMediaId: 'Image not found.' } });
  }
  if (input.cityId) {
    const city = await prisma.city.findUnique({ where: { id: input.cityId }, select: { id: true } });
    if (!city) throw badRequest('Choose a valid city.', { fields: { cityId: 'City not found.' } });
  }
}

// ---------------------------------------------------------------------------------------------------
// Discount codes
// ---------------------------------------------------------------------------------------------------

const APPLIES_TO = ['ORDERS', 'BOOKINGS', 'AI_PACKAGES'] as const;
const zCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9_-]{1,39}$/, 'Use 2-40 letters, digits, "-" or "_".');
const zLimit = z.number().int().min(1).max(1_000_000).nullable().optional();

const discountFields = {
  code: zCode,
  description: zNullableText(300),
  type: z.enum(['PERCENT', 'FIXED']),
  /** PERCENT: whole percent 1-100. FIXED: whole PKR ≥ 1. */
  value: z.number().int('Use a whole number.').min(1).max(1_000_000_000),
  maxDiscount: zRupees.min(1).nullable().optional(),
  minOrderAmount: zRupees.nullable().optional(),
  appliesTo: z.enum(APPLIES_TO, { error: 'Discount codes apply to ORDERS, BOOKINGS or AI_PACKAGES.' }),
  startsAt: zDate.nullable().optional(),
  endsAt: zDate.nullable().optional(),
  usageLimit: zLimit,
  perUserLimit: zLimit,
  active: z.boolean().default(true),
};
const discountBody = z.object(discountFields);
const discountPatch = z.object(discountFields).partial().extend({ active: z.boolean().optional() });

export interface AdminDiscountCodeDTO {
  id: string;
  code: string;
  description: string | null;
  type: 'PERCENT' | 'FIXED';
  /** PERCENT: whole percent (e.g. 10). FIXED: whole PKR. */
  value: number;
  maxDiscount: number | null;
  minOrderAmount: number | null;
  appliesTo: string;
  startsAt: string | null;
  endsAt: string | null;
  usageLimit: number | null;
  perUserLimit: number | null;
  usedCount: number;
  active: boolean;
  status: 'ACTIVE' | 'SCHEDULED' | 'EXPIRED' | 'INACTIVE';
  createdAt: string;
  updatedAt: string;
}

function discountDTO(row: DiscountCode): AdminDiscountCodeDTO {
  return {
    id: row.id,
    code: row.code,
    description: row.description,
    type: row.type,
    value: row.type === 'PERCENT' ? Math.round(row.value / 100) : row.value,
    maxDiscount: row.maxDiscount,
    minOrderAmount: row.minOrderAmount,
    appliesTo: row.appliesTo,
    startsAt: iso(row.startsAt),
    endsAt: iso(row.endsAt),
    usageLimit: row.usageLimit,
    perUserLimit: row.perUserLimit,
    usedCount: row.usedCount,
    active: row.active,
    status: windowStatus(row),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function assertDiscountRules(merged: { type: 'PERCENT' | 'FIXED'; value: number; startsAt: Date | null; endsAt: Date | null; usageLimit: number | null; perUserLimit: number | null }): void {
  if (merged.type === 'PERCENT' && (merged.value < 1 || merged.value > 100)) {
    throw badRequest('A percentage discount must be between 1 and 100.', { fields: { value: 'Between 1 and 100.' } });
  }
  if (merged.usageLimit !== null && merged.perUserLimit !== null && merged.perUserLimit > merged.usageLimit) {
    throw badRequest('The per-customer limit cannot be higher than the total limit.', { fields: { perUserLimit: 'Must not exceed the total limit.' } });
  }
  assertWindow(merged.startsAt, merged.endsAt);
}

const codeTaken = () => new AppError('DISCOUNT_CODE_TAKEN', 'This code already exists. Choose another one.', { statusCode: 409, details: { fields: { code: 'Already exists.' } } });

// ---------------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------------

export const adminMarketingRoutes: FastifyPluginAsync = async (app) => {
  const MARKETING = adminGuard('MARKETING');

  // ---- banners
  const bannerQuery = listQuery(['sortOrder', 'createdAt'] as const).extend({ active: zQueryBoolean.optional() });
  app.get('/banners', { preHandler: MARKETING }, async (req) => {
    const query = parseQuery(bannerQuery, req);
    const where: Prisma.HomeBannerWhereInput = {
      ...(query.active !== undefined ? { active: query.active } : {}),
      ...(query.q ? { OR: [{ title: contains(query.q) }, { subtitle: contains(query.q) }] } : {}),
    };
    const sort = query.sort === 'sortOrder' ? [{ sortOrder: 'asc' as const }, { createdAt: 'desc' as const }, { id: 'asc' as const }] : orderBy(query.sort, query.order);
    return paginate(query, (args) => prisma.homeBanner.findMany({ where, include: bannerInclude, orderBy: sort, ...args }), () => prisma.homeBanner.count({ where }), bannerDTO);
  });

  app.post('/banners', { preHandler: MARKETING }, async (req, reply) => {
    const body = parseBody(bannerBody, req);
    assertWindow(body.startsAt, body.endsAt);
    await assertBannerRefs(body);
    const row = await prisma.$transaction(async (tx) => {
      const created = await tx.homeBanner.create({
        data: {
          title: body.title,
          subtitle: body.subtitle ?? null,
          imageMediaId: body.imageMediaId ?? null,
          imageKey: body.imageKey ?? null,
          ctaLabel: body.ctaLabel ?? null,
          ctaRoute: body.ctaRoute ?? null,
          audience: body.audience,
          cityId: body.cityId ?? null,
          sortOrder: body.sortOrder,
          active: body.active,
          startsAt: body.startsAt ?? null,
          endsAt: body.endsAt ?? null,
          isSponsored: false,
        },
        include: bannerInclude,
      });
      await adminAudit(req, { action: 'admin.banner.create', entityType: 'HomeBanner', entityId: created.id, after: body }, tx);
      return created;
    });
    return reply.code(201).send(bannerDTO(row));
  });

  app.patch('/banners/:id', { preHandler: MARKETING }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(bannerPatch, req);
    await assertBannerRefs(body);
    const row = await prisma.$transaction(async (tx) => {
      const before: HomeBanner | null = await tx.homeBanner.findUnique({ where: { id } });
      if (!before) throw notFound('Banner not found.');
      assertWindow(body.startsAt === undefined ? before.startsAt : body.startsAt, body.endsAt === undefined ? before.endsAt : body.endsAt);
      const updated = await tx.homeBanner.update({ where: { id }, data: { ...body, isSponsored: false }, include: bannerInclude });
      await adminAudit(req, { action: 'admin.banner.update', entityType: 'HomeBanner', entityId: id, before, after: body }, tx);
      return updated;
    });
    return bannerDTO(row);
  });

  // ---- discount codes
  const discountQuery = listQuery(['createdAt', 'code', 'usedCount'] as const).extend({ active: zQueryBoolean.optional(), appliesTo: z.enum(APPLIES_TO).optional() });
  app.get('/discount-codes', { preHandler: MARKETING }, async (req) => {
    const query = parseQuery(discountQuery, req);
    const where: Prisma.DiscountCodeWhereInput = {
      appliesTo: query.appliesTo ?? { in: [...APPLIES_TO] },
      ...(query.active !== undefined ? { active: query.active } : {}),
      ...(query.q ? { OR: [{ code: contains(query.q) }, { description: contains(query.q) }] } : {}),
    };
    return paginate(query, (args) => prisma.discountCode.findMany({ where, orderBy: orderBy(query.sort, query.order), ...args }), () => prisma.discountCode.count({ where }), discountDTO);
  });

  app.post('/discount-codes', { preHandler: MARKETING }, async (req, reply) => {
    const body = parseBody(discountBody, req);
    const merged = { type: body.type, value: body.value, startsAt: body.startsAt ?? null, endsAt: body.endsAt ?? null, usageLimit: body.usageLimit ?? null, perUserLimit: body.perUserLimit ?? null };
    assertDiscountRules(merged);
    try {
      const row = await prisma.$transaction(async (tx) => {
        if (await tx.discountCode.findUnique({ where: { code: body.code }, select: { id: true } })) throw codeTaken();
        const created = await tx.discountCode.create({
          data: {
            ...merged,
            code: body.code,
            description: body.description ?? null,
            value: body.type === 'PERCENT' ? body.value * 100 : body.value,
            maxDiscount: body.maxDiscount ?? null,
            minOrderAmount: body.minOrderAmount ?? null,
            appliesTo: body.appliesTo,
            active: body.active,
          },
        });
        await adminAudit(req, { action: 'admin.discount_code.create', entityType: 'DiscountCode', entityId: created.id, after: body }, tx);
        return created;
      });
      return reply.code(201).send(discountDTO(row));
    } catch (error) {
      if (isPrismaError(error, 'P2002')) throw codeTaken();
      throw error;
    }
  });

  app.patch('/discount-codes/:id', { preHandler: MARKETING }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(discountPatch, req);
    try {
      const row = await prisma.$transaction(async (tx) => {
        const before = await tx.discountCode.findUnique({ where: { id } });
        if (!before) throw notFound('Discount code not found.');
        const type = body.type ?? before.type;
        const value = body.value ?? (before.type === 'PERCENT' ? Math.round(before.value / 100) : before.value);
        if (body.type && body.type !== before.type && body.value === undefined) {
          throw badRequest('Give the new value when changing the discount type.', { fields: { value: 'Required when the type changes.' } });
        }
        const merged = {
          type,
          value,
          startsAt: body.startsAt === undefined ? before.startsAt : body.startsAt,
          endsAt: body.endsAt === undefined ? before.endsAt : body.endsAt,
          usageLimit: body.usageLimit === undefined ? before.usageLimit : body.usageLimit,
          perUserLimit: body.perUserLimit === undefined ? before.perUserLimit : body.perUserLimit,
        };
        assertDiscountRules(merged);
        if (body.code && body.code !== before.code && (await tx.discountCode.findUnique({ where: { code: body.code }, select: { id: true } }))) throw codeTaken();
        const updated = await tx.discountCode.update({
          where: { id },
          data: { ...body, ...(body.type !== undefined || body.value !== undefined ? { type, value: type === 'PERCENT' ? value * 100 : value } : {}) },
        });
        await adminAudit(req, { action: 'admin.discount_code.update', entityType: 'DiscountCode', entityId: id, before, after: body }, tx);
        return updated;
      });
      return discountDTO(row);
    } catch (error) {
      if (isPrismaError(error, 'P2002')) throw codeTaken();
      throw error;
    }
  });
};
