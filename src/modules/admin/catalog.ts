/**
 * Admin - catalog (permission CATALOG; product views and featuring also MARKETING). OWNER: WS2.
 * Contract: docs/api/admin.md §3 (product views), §4 (sections, categories, units), §5 (services).
 *
 * - Reference data: categories (edit / activate / reorder - the 8 main categories are fixed, so they cannot be
 *   created or deleted), subcategories = plant sections (parentId null) and sub-sections (parentId = a section
 *   of the same category; at most 3 levels), services and units (create / edit / activate / reorder / delete
 *   when unused - deleting something in use answers 409 "deactivate instead").
 * - Products: read-only list / detail views, deactivate { reason } and feature { until }. Products are created
 *   and edited under /store/products (admin/store.ts); there is no review step (approve / reject removed).
 * Public catalog reads are cached by the CATALOG module for up to 5 minutes.
 */
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

import { authUser } from '../../lib/auth/guards';
import { CatalogKind, prisma, ProductStatus, UnitDimension, type Prisma, type Tx } from '../../lib/db';
import { badRequest, conflict, notFound } from '../../lib/errors';
import { idParamsSchema, paginate, parseBody, parseParams, parseQuery, zDateTime, zId, zQueryBoolean } from '../../lib/http';
import { mediaUrlOrNull } from '../media/service';
import { allVariantsArgs, toSupplierVariantDTO } from '../suppliers/variants';
import { adminAudit, adminGuard, contains, isForeignKeyViolation, isUuid, iso, listQuery, orderBy, reasonBody, reorderBody } from './common';

/** "Interlocking Pavers (60mm)" → "interlocking-pavers-60mm". */
export function slugify(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

const zSlug = z
  .string()
  .trim()
  .min(2)
  .max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, numbers and dashes.');
const zName = z.string().trim().min(2).max(120);
const zDescription = z.string().trim().max(2000).nullable().optional();
const zIcon = z
  .string()
  .trim()
  .max(60)
  .regex(/^[a-z0-9-]+$/, 'Use a lucide icon name, e.g. "sprout".')
  .nullable()
  .optional();
const zImageKey = z.string().trim().max(120).nullable().optional();

async function deleteOrConflict(run: () => Promise<unknown>, what: string): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (isForeignKeyViolation(error)) throw conflict(`This ${what} is in use. Deactivate it instead of deleting it.`, { reason: 'IN_USE' });
    throw error;
  }
}

async function reorder(tx: Tx, model: 'category' | 'subcategory' | 'service' | 'unit', ids: string[], scope: Record<string, string> = {}): Promise<void> {
  const delegate = tx[model] as unknown as {
    count(args: { where: Record<string, unknown> }): Promise<number>;
    updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
  const found = await delegate.count({ where: { id: { in: ids }, ...scope } });
  if (found !== ids.length) throw badRequest('Some ids do not belong to this list. Refresh and try again.', { fields: { ids: 'Unknown id.' } });
  for (const [index, id] of ids.entries()) await delegate.updateMany({ where: { id }, data: { sortOrder: (index + 1) * 10 } });
}

function categoryItem(row: Prisma.CategoryGetPayload<{ include: { _count: { select: { subcategories: true; services: true; products: true } } } }>) {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    shortName: row.shortName,
    description: row.description,
    icon: row.icon,
    imageKey: row.imageKey,
    sortOrder: row.sortOrder,
    active: row.active,
    counts: row._count,
    updatedAt: row.updatedAt.toISOString(),
  };
}

const productListInclude = {
  supplier: { select: { id: true, businessName: true, verificationStatus: true, userId: true, user: { select: { status: true } } } },
  category: { select: { id: true, name: true } },
  subcategory: { select: { id: true, name: true } },
  unit: { select: { code: true, shortLabel: true } },
  images: { orderBy: { sortOrder: 'asc' }, take: 1, include: { media: { select: { storageKey: true, visibility: true } } } },
  variants: allVariantsArgs,
} satisfies Prisma.ProductInclude;

type ProductRow = Prisma.ProductGetPayload<{ include: typeof productListInclude }>;

function productItem(row: ProductRow) {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    status: row.status,
    rejectionReason: row.rejectionReason,
    price: row.price,
    /** Sold in sizes; price is then the lowest active size price. */
    hasVariants: row.variants.some((variant) => variant.active),
    variants: row.variants.map((variant) => toSupplierVariantDTO(variant, row)),
    unit: row.unit,
    category: row.category,
    subcategory: row.subcategory,
    supplier: { id: row.supplier.id, businessName: row.supplier.businessName, verificationStatus: row.supplier.verificationStatus, userId: row.supplier.userId, accountStatus: row.supplier.user.status },
    imageUrl: mediaUrlOrNull(row.images[0]?.media),
    stockQuantity: row.stockQuantity,
    trackInventory: row.trackInventory,
    soldCount: row.soldCount,
    ratingAvg: row.ratingAvg,
    ratingCount: row.ratingCount,
    isFeatured: row.isFeatured,
    featuredUntil: iso(row.featuredUntil),
    isDemo: row.isDemo,
    quoteOnly: row.quoteOnly,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    route: `/product/${row.id}`,
  };
}

async function loadProduct(id: string) {
  const row = await prisma.product.findUnique({ where: { id }, include: productListInclude });
  if (!row) throw notFound('Product not found.');
  return row;
}

async function productDetail(id: string) {
  const row = await prisma.product.findUnique({
    where: { id },
    include: { ...productListInclude, images: { orderBy: { sortOrder: 'asc' }, include: { media: { select: { id: true, storageKey: true, visibility: true, width: true, height: true } } } } },
  });
  if (!row) throw notFound('Product not found.');
  return {
    ...productItem(row as unknown as ProductRow),
    description: row.description,
    specs: row.specs,
    compareAtPrice: row.compareAtPrice,
    minOrderQty: row.minOrderQty,
    maxOrderQty: row.maxOrderQty,
    stepQty: row.stepQty,
    deliveryChargeType: row.deliveryChargeType,
    deliveryCharge: row.deliveryCharge,
    leadTimeDays: row.leadTimeDays,
    images: row.images.map((image) => ({ id: image.id, url: mediaUrlOrNull(image.media), width: image.media.width, height: image.media.height, alt: image.alt })),
  };
}

const featureBody = z.object({ until: zDateTime.nullable() }).refine((v) => v.until === null || v.until.getTime() > Date.now(), { message: 'Choose a date in the future (or null to stop featuring).', path: ['until'] });

export const adminCatalogRoutes: FastifyPluginAsync = async (app) => {
  const CATALOG = adminGuard('CATALOG');
  const FEATURE = adminGuard('CATALOG', 'MARKETING');

  // ------------------------------------------------------------------ categories ----------------------
  app.get('/catalog/categories', { preHandler: CATALOG }, async () => {
    const rows = await prisma.category.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], include: { _count: { select: { subcategories: true, services: true, products: true } } } });
    return { items: rows.map(categoryItem) };
  });

  app.patch('/catalog/categories/:id', { preHandler: CATALOG }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(z.object({ name: zName.optional(), shortName: z.string().trim().min(2).max(40).optional(), description: zDescription, icon: zIcon, imageKey: zImageKey, active: z.boolean().optional() }), req);
    const row = await prisma.$transaction(async (tx) => {
      const before = await tx.category.findUnique({ where: { id } });
      if (!before) throw notFound('Category not found.');
      const updated = await tx.category.update({ where: { id }, data: body, include: { _count: { select: { subcategories: true, services: true, products: true } } } });
      await adminAudit(req, { action: 'admin.catalog.category.update', entityType: 'Category', entityId: id, before, after: body }, tx);
      return updated;
    });
    return categoryItem(row);
  });

  app.post('/catalog/categories/reorder', { preHandler: CATALOG }, async (req) => {
    const { ids } = parseBody(reorderBody, req);
    await prisma.$transaction(async (tx) => {
      await reorder(tx, 'category', ids);
      await adminAudit(req, { action: 'admin.catalog.category.reorder', entityType: 'Category', after: { ids } }, tx);
    });
    return { ok: true };
  });

  // ------------------------------------------------------------------ subcategories -------------------
  const subcategorySelect = {
    id: true,
    categoryId: true,
    parentId: true,
    slug: true,
    name: true,
    kind: true,
    description: true,
    icon: true,
    sortOrder: true,
    active: true,
    updatedAt: true,
    _count: { select: { children: true, products: true, services: true } },
  } satisfies Prisma.SubcategorySelect;
  const subItem = (row: Prisma.SubcategoryGetPayload<{ select: typeof subcategorySelect }>) => {
    const { _count, ...rest } = row;
    return { ...rest, level: row.parentId ? 3 : 2, counts: _count, updatedAt: row.updatedAt.toISOString() };
  };

  /**
   * A sub-section's parent must be a section (level 2, parentId null) of the same category, and a section that
   * has sub-sections cannot itself become a sub-section (at most 3 levels).
   */
  async function validateParent(tx: Tx, input: { id?: string; categoryId: string; parentId: string | null }): Promise<void> {
    if (!input.parentId) return;
    if (input.parentId === input.id) throw badRequest('A section cannot be its own parent.', { fields: { parentId: 'Choose another section.' } });
    const parent = await tx.subcategory.findUnique({ where: { id: input.parentId }, select: { categoryId: true, parentId: true } });
    if (!parent || parent.categoryId !== input.categoryId) throw badRequest('Choose a section of the same category.', { fields: { parentId: 'Not a section of this category.' } });
    if (parent.parentId) throw badRequest('Sub-sections cannot have their own sub-sections. Choose a main section.', { fields: { parentId: 'Choose a main section.' } });
    if (input.id && (await tx.subcategory.count({ where: { parentId: input.id } })) > 0) {
      throw badRequest('This section has sub-sections, so it cannot become a sub-section itself.', { fields: { parentId: 'This section has sub-sections.' } });
    }
  }

  app.get('/catalog/subcategories', { preHandler: CATALOG }, async (req) => {
    const query = parseQuery(
      z.object({
        categoryId: zId.optional(),
        /** A section id → its sub-sections; "none" → only top-level sections. */
        parentId: z.union([zId, z.literal('none')]).optional(),
        kind: z.enum(CatalogKind).optional(),
        active: zQueryBoolean.optional(),
      }),
      req,
    );
    const rows = await prisma.subcategory.findMany({
      where: {
        ...(query.categoryId ? { categoryId: query.categoryId } : {}),
        ...(query.parentId ? { parentId: query.parentId === 'none' ? null : query.parentId } : {}),
        ...(query.kind ? { kind: query.kind } : {}),
        ...(query.active !== undefined ? { active: query.active } : {}),
      },
      orderBy: [{ categoryId: 'asc' }, { sortOrder: 'asc' }, { name: 'asc' }],
      select: subcategorySelect,
    });
    return { items: rows.map(subItem) };
  });

  app.post('/catalog/subcategories', { preHandler: CATALOG }, async (req, reply) => {
    const body = parseBody(
      z.object({ categoryId: zId, parentId: zId.nullable().optional(), name: zName, slug: zSlug.optional(), kind: z.enum(CatalogKind), description: zDescription, icon: zIcon, active: z.boolean().default(true) }),
      req,
    );
    const row = await prisma.$transaction(async (tx) => {
      if (!(await tx.category.findUnique({ where: { id: body.categoryId }, select: { id: true } }))) throw badRequest('Category not found.', { fields: { categoryId: 'Unknown category.' } });
      const parentId = body.parentId ?? null;
      await validateParent(tx, { categoryId: body.categoryId, parentId });
      const slug = body.slug ?? slugify(body.name);
      if (await tx.subcategory.findUnique({ where: { categoryId_slug: { categoryId: body.categoryId, slug } }, select: { id: true } })) {
        throw conflict('A section with this name already exists in this category. Use another name or slug.', { fields: { slug: 'Already used in this category.' } });
      }
      const max = await tx.subcategory.aggregate({ where: { categoryId: body.categoryId, parentId }, _max: { sortOrder: true } });
      const created = await tx.subcategory.create({
        data: {
          categoryId: body.categoryId,
          parentId,
          name: body.name,
          slug,
          kind: body.kind,
          description: body.description ?? null,
          icon: body.icon ?? null,
          active: body.active,
          sortOrder: (max._max.sortOrder ?? 0) + 10,
        },
        select: subcategorySelect,
      });
      await adminAudit(req, { action: 'admin.catalog.subcategory.create', entityType: 'Subcategory', entityId: created.id, after: body }, tx);
      return created;
    });
    return reply.code(201).send(subItem(row));
  });

  app.patch('/catalog/subcategories/:id', { preHandler: CATALOG }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(
      z.object({ name: zName.optional(), slug: zSlug.optional(), parentId: zId.nullable().optional(), kind: z.enum(CatalogKind).optional(), description: zDescription, icon: zIcon, active: z.boolean().optional() }),
      req,
    );
    const row = await prisma.$transaction(async (tx) => {
      const before = await tx.subcategory.findUnique({ where: { id }, select: subcategorySelect });
      if (!before) throw notFound('Section not found.');
      if (body.parentId !== undefined) await validateParent(tx, { id, categoryId: before.categoryId, parentId: body.parentId });
      if (body.slug && body.slug !== before.slug && (await tx.subcategory.findUnique({ where: { categoryId_slug: { categoryId: before.categoryId, slug: body.slug } }, select: { id: true } }))) {
        throw conflict('This slug is already used in this category.', { fields: { slug: 'Already used in this category.' } });
      }
      const updated = await tx.subcategory.update({ where: { id }, data: body, select: subcategorySelect });
      const { _count: _ignored, ...beforeRow } = before;
      await adminAudit(req, { action: 'admin.catalog.subcategory.update', entityType: 'Subcategory', entityId: id, before: beforeRow, after: body }, tx);
      return updated;
    });
    return subItem(row);
  });

  app.delete('/catalog/subcategories/:id', { preHandler: CATALOG }, async (req, reply) => {
    const { id } = parseParams(idParamsSchema, req);
    await deleteOrConflict(
      () =>
        prisma.$transaction(async (tx) => {
          const before = await tx.subcategory.findUnique({ where: { id }, select: subcategorySelect });
          if (!before) throw notFound('Section not found.');
          await tx.subcategory.delete({ where: { id } });
          await adminAudit(req, { action: 'admin.catalog.subcategory.delete', entityType: 'Subcategory', entityId: id, before }, tx);
        }),
      'section',
    );
    return reply.code(204).send();
  });

  app.post('/catalog/subcategories/reorder', { preHandler: CATALOG }, async (req) => {
    const body = parseBody(z.object({ categoryId: zId, ids: reorderBody.shape.ids }), req);
    await prisma.$transaction(async (tx) => {
      await reorder(tx, 'subcategory', body.ids, { categoryId: body.categoryId });
      await adminAudit(req, { action: 'admin.catalog.subcategory.reorder', entityType: 'Subcategory', after: body }, tx);
    });
    return { ok: true };
  });

  // ------------------------------------------------------------------ services ------------------------
  const serviceInclude = {
    category: { select: { id: true, name: true } },
    subcategory: { select: { id: true, name: true } },
    defaultUnit: { select: { id: true, code: true, label: true } },
    imageMedia: { select: { id: true, storageKey: true, visibility: true, width: true, height: true } },
  } satisfies Prisma.ServiceInclude;
  const serviceItem = (row: Prisma.ServiceGetPayload<{ include: typeof serviceInclude }>) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    category: row.category,
    subcategory: row.subcategory,
    defaultUnit: row.defaultUnit,
    /** The service photo (customers see it on service cards and the service page), or null. */
    image: row.imageMedia ? { mediaId: row.imageMedia.id, url: mediaUrlOrNull(row.imageMedia)!, width: row.imageMedia.width, height: row.imageMedia.height } : null,
    imageUrl: mediaUrlOrNull(row.imageMedia),
    active: row.active,
    sortOrder: row.sortOrder,
    updatedAt: row.updatedAt.toISOString(),
  });
  const serviceBody = z.object({
    categoryId: zId,
    subcategoryId: zId.nullable().optional(),
    name: zName,
    slug: zSlug.optional(),
    description: zDescription,
    defaultUnitId: zId.nullable().optional(),
    /** Service photo: a PRODUCT_IMAGE upload (POST /media kind PRODUCT_IMAGE); null removes the photo. */
    imageMediaId: zId.nullable().optional(),
    active: z.boolean().default(true),
  });

  /**
   * Service photo check (same rule as house-store product photos, suppliers/products.ts validateImages): PUBLIC
   * PRODUCT_IMAGE media uploaded by the actor or by any ADMIN with CATALOG or SUPER_ADMIN, or the service's
   * current photo.
   */
  async function validateServiceImage(tx: Tx, mediaId: string, actorUserId: string, currentMediaId: string | null): Promise<void> {
    if (mediaId === currentMediaId) return;
    const media = await tx.mediaAsset.findUnique({
      where: { id: mediaId },
      select: { kind: true, visibility: true, ownerUserId: true, owner: { select: { roles: true, adminPermissions: true } } },
    });
    const staffUpload =
      media !== null &&
      (media.ownerUserId === actorUserId ||
        (media.owner.roles.includes('ADMIN') && (media.owner.adminPermissions.includes('CATALOG') || media.owner.adminPermissions.includes('SUPER_ADMIN'))));
    if (!media || media.kind !== 'PRODUCT_IMAGE' || media.visibility !== 'PUBLIC' || !staffUpload) {
      const message = 'This photo cannot be used. Please upload it again.';
      throw badRequest(message, { fields: { imageMediaId: message } });
    }
  }

  async function validateServiceRefs(tx: Tx, input: { categoryId: string; subcategoryId?: string | null | undefined; defaultUnitId?: string | null | undefined }): Promise<void> {
    if (!(await tx.category.findUnique({ where: { id: input.categoryId }, select: { id: true } }))) throw badRequest('Category not found.', { fields: { categoryId: 'Unknown category.' } });
    if (input.subcategoryId) {
      const sub = await tx.subcategory.findUnique({ where: { id: input.subcategoryId }, select: { categoryId: true, kind: true } });
      if (!sub || sub.categoryId !== input.categoryId) throw badRequest('The subcategory must belong to the category.', { fields: { subcategoryId: 'Not in this category.' } });
      if (sub.kind === 'PRODUCT') throw badRequest('Choose a service subcategory (SERVICE or BOTH).', { fields: { subcategoryId: 'Product-only subcategory.' } });
    }
    if (input.defaultUnitId && !(await tx.unit.findUnique({ where: { id: input.defaultUnitId }, select: { id: true } }))) throw badRequest('Unit not found.', { fields: { defaultUnitId: 'Unknown unit.' } });
  }

  app.get('/catalog/services', { preHandler: CATALOG }, async (req) => {
    const query = parseQuery(listQuery(['sortOrder', 'name', 'createdAt'] as const).extend({ categoryId: zId.optional(), active: zQueryBoolean.optional(), order: z.enum(['asc', 'desc']).default('asc') }), req);
    const where: Prisma.ServiceWhereInput = {
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.active !== undefined ? { active: query.active } : {}),
      ...(query.q ? { OR: [{ name: contains(query.q) }, { slug: contains(query.q) }] } : {}),
    };
    return paginate(query, (args) => prisma.service.findMany({ where, include: serviceInclude, orderBy: orderBy(query.sort, query.order), ...args }), () => prisma.service.count({ where }), serviceItem);
  });

  app.post('/catalog/services', { preHandler: CATALOG }, async (req, reply) => {
    const body = parseBody(serviceBody, req);
    const row = await prisma.$transaction(async (tx) => {
      await validateServiceRefs(tx, body);
      if (body.imageMediaId) await validateServiceImage(tx, body.imageMediaId, authUser(req).id, null);
      const max = await tx.service.aggregate({ where: { categoryId: body.categoryId }, _max: { sortOrder: true } });
      const created = await tx.service.create({
        data: {
          categoryId: body.categoryId,
          subcategoryId: body.subcategoryId ?? null,
          name: body.name,
          slug: body.slug ?? slugify(body.name),
          description: body.description ?? null,
          defaultUnitId: body.defaultUnitId ?? null,
          imageMediaId: body.imageMediaId ?? null,
          active: body.active,
          sortOrder: (max._max.sortOrder ?? 0) + 10,
        },
        include: serviceInclude,
      });
      await adminAudit(req, { action: 'admin.catalog.service.create', entityType: 'Service', entityId: created.id, after: body }, tx);
      return created;
    });
    return reply.code(201).send(serviceItem(row));
  });

  app.patch('/catalog/services/:id', { preHandler: CATALOG }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(serviceBody.partial().extend({ active: z.boolean().optional() }), req);
    const row = await prisma.$transaction(async (tx) => {
      const before = await tx.service.findUnique({ where: { id } });
      if (!before) throw notFound('Service not found.');
      await validateServiceRefs(tx, {
        categoryId: body.categoryId ?? before.categoryId,
        subcategoryId: body.subcategoryId !== undefined ? body.subcategoryId : before.subcategoryId,
        defaultUnitId: body.defaultUnitId !== undefined ? body.defaultUnitId : before.defaultUnitId,
      });
      if (body.imageMediaId) await validateServiceImage(tx, body.imageMediaId, authUser(req).id, before.imageMediaId);
      const updated = await tx.service.update({ where: { id }, data: body, include: serviceInclude });
      await adminAudit(req, { action: 'admin.catalog.service.update', entityType: 'Service', entityId: id, before, after: body }, tx);
      return updated;
    });
    return serviceItem(row);
  });

  app.delete('/catalog/services/:id', { preHandler: CATALOG }, async (req, reply) => {
    const { id } = parseParams(idParamsSchema, req);
    await deleteOrConflict(
      () =>
        prisma.$transaction(async (tx) => {
          const before = await tx.service.findUnique({ where: { id } });
          if (!before) throw notFound('Service not found.');
          await tx.service.delete({ where: { id } });
          await adminAudit(req, { action: 'admin.catalog.service.delete', entityType: 'Service', entityId: id, before }, tx);
        }),
      'service',
    );
    return reply.code(204).send();
  });

  app.post('/catalog/services/reorder', { preHandler: CATALOG }, async (req) => {
    const body = parseBody(z.object({ categoryId: zId, ids: reorderBody.shape.ids }), req);
    await prisma.$transaction(async (tx) => {
      await reorder(tx, 'service', body.ids, { categoryId: body.categoryId });
      await adminAudit(req, { action: 'admin.catalog.service.reorder', entityType: 'Service', after: body }, tx);
    });
    return { ok: true };
  });

  // ------------------------------------------------------------------ units ---------------------------
  const unitItem = (row: Prisma.UnitGetPayload<object>) => ({ id: row.id, code: row.code, label: row.label, shortLabel: row.shortLabel, dimension: row.dimension, active: row.active, sortOrder: row.sortOrder, updatedAt: row.updatedAt.toISOString() });
  const unitBody = z.object({
    code: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^PER_[A-Z0-9_]{2,40}$/, 'Use a code like PER_PLANT.'),
    label: z.string().trim().min(2).max(60),
    shortLabel: z.string().trim().min(1).max(30),
    dimension: z.enum(UnitDimension),
    active: z.boolean().default(true),
  });

  app.get('/catalog/units', { preHandler: CATALOG }, async () => ({ items: (await prisma.unit.findMany({ orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }] })).map(unitItem) }));

  app.post('/catalog/units', { preHandler: CATALOG }, async (req, reply) => {
    const body = parseBody(unitBody, req);
    const row = await prisma.$transaction(async (tx) => {
      const max = await tx.unit.aggregate({ _max: { sortOrder: true } });
      const created = await tx.unit.create({ data: { ...body, sortOrder: (max._max.sortOrder ?? 0) + 10 } });
      await adminAudit(req, { action: 'admin.catalog.unit.create', entityType: 'Unit', entityId: created.id, after: body }, tx);
      return created;
    });
    return reply.code(201).send(unitItem(row));
  });

  app.patch('/catalog/units/:id', { preHandler: CATALOG }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(unitBody.omit({ code: true }).partial().extend({ active: z.boolean().optional() }), req);
    const row = await prisma.$transaction(async (tx) => {
      const before = await tx.unit.findUnique({ where: { id } });
      if (!before) throw notFound('Unit not found.');
      const updated = await tx.unit.update({ where: { id }, data: body });
      await adminAudit(req, { action: 'admin.catalog.unit.update', entityType: 'Unit', entityId: id, before, after: body }, tx);
      return updated;
    });
    return unitItem(row);
  });

  app.delete('/catalog/units/:id', { preHandler: CATALOG }, async (req, reply) => {
    const { id } = parseParams(idParamsSchema, req);
    await deleteOrConflict(
      () =>
        prisma.$transaction(async (tx) => {
          const before = await tx.unit.findUnique({ where: { id } });
          if (!before) throw notFound('Unit not found.');
          await tx.unit.delete({ where: { id } });
          await adminAudit(req, { action: 'admin.catalog.unit.delete', entityType: 'Unit', entityId: id, before }, tx);
        }),
      'unit',
    );
    return reply.code(204).send();
  });

  app.post('/catalog/units/reorder', { preHandler: CATALOG }, async (req) => {
    const { ids } = parseBody(reorderBody, req);
    await prisma.$transaction(async (tx) => {
      await reorder(tx, 'unit', ids);
      await adminAudit(req, { action: 'admin.catalog.unit.reorder', entityType: 'Unit', after: { ids } }, tx);
    });
    return { ok: true };
  });

  // ------------------------------------------------------------------ product moderation --------------
  const productQuery = listQuery(['createdAt', 'updatedAt', 'price', 'name', 'soldCount'] as const).extend({
    status: z.enum(ProductStatus).optional(),
    supplierId: zId.optional(),
    categoryId: zId.optional(),
    featured: zQueryBoolean.optional(),
    isDemo: zQueryBoolean.optional(),
  });

  app.get('/catalog/products', { preHandler: FEATURE }, async (req) => {
    const query = parseQuery(productQuery, req);
    const now = new Date();
    const where: Prisma.ProductWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.supplierId ? { supplierId: query.supplierId } : {}),
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.isDemo !== undefined ? { isDemo: query.isDemo } : {}),
      ...(query.featured === true ? { isFeatured: true, OR: [{ featuredUntil: null }, { featuredUntil: { gt: now } }] } : {}),
      ...(query.q ? { AND: [{ OR: [...(isUuid(query.q) ? [{ id: query.q }] : []), { name: contains(query.q) }, { supplier: { businessName: contains(query.q) } }] }] } : {}),
    };
    return paginate(query, (args) => prisma.product.findMany({ where, include: productListInclude, orderBy: orderBy(query.sort, query.order), ...args }), () => prisma.product.count({ where }), productItem);
  });

  app.get('/catalog/products/:id', { preHandler: FEATURE }, async (req) => productDetail(parseParams(idParamsSchema, req).id));

  app.post('/catalog/products/:id/deactivate', { preHandler: CATALOG }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { reason } = parseBody(reasonBody, req);
    const product = await loadProduct(id);
    await prisma.$transaction(async (tx) => {
      const moved = await tx.product.updateMany({ where: { id, status: 'ACTIVE' }, data: { status: 'INACTIVE', isFeatured: false, featuredUntil: null } });
      if (moved.count !== 1) throw conflict('Only live (active) products can be deactivated.', { status: product.status });
      await adminAudit(req, { action: 'admin.product.deactivate', entityType: 'Product', entityId: id, before: { status: 'ACTIVE' }, after: { status: 'INACTIVE', reason } }, tx);
    });
    return productDetail(id);
  });

  app.post('/catalog/products/:id/feature', { preHandler: FEATURE }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const { until } = parseBody(featureBody, req);
    const product = await loadProduct(id);
    if (until && product.status !== 'ACTIVE') throw conflict('Only live (active) products can be featured.', { status: product.status });
    await prisma.$transaction(async (tx) => {
      await tx.product.update({ where: { id }, data: { isFeatured: until !== null, featuredUntil: until } });
      await adminAudit(req, { action: 'admin.product.feature', entityType: 'Product', entityId: id, before: { isFeatured: product.isFeatured, featuredUntil: product.featuredUntil }, after: { isFeatured: until !== null, featuredUntil: until } }, tx);
    });
    return productDetail(id);
  });
};
