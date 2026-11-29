/**
 * Admin - app settings (§17) and cities / areas (§18). Permission SETTINGS. OWNER: WS2. Contract: docs/api/admin.md.
 *
 *   GET  /settings                              visible settings (SUPER_ADMIN also sees otp.* / sms.*)
 *   PUT  /settings/:key            { value }    setSetting() validates + audits ("settings.update")
 *   GET  /locations/cities                      every city (any status) with area counts
 *   PATCH /locations/cities/:id   { status?, isPilot?, sortOrder? }
 *   GET  /locations/cities/:id/areas            every area of the city (active and inactive)
 *   POST /locations/cities/:id/areas { name, slug?, lat?, lng? }
 *   PATCH /locations/cities/:id/areas/:areaId { name?, active?, lat?, lng? }
 */
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { authUser } from '../../lib/auth/guards';
import { CityStatus, isUniqueViolation, prisma, type Area, type Prisma } from '../../lib/db';
import { conflict, forbidden, notFound } from '../../lib/errors';
import { idParamsSchema, parseBody, parseParams, zId } from '../../lib/http';
import { listSettings, setSetting, settingVisibility, type SettingListItem } from '../../lib/settings';
import { toCityDTO } from '../locations/dto';
import { zLat, zLng } from '../projects/schemas';
import { adminAudit, adminGuard, iso, isSuperAdmin } from './common';

// ---------------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------------

/** A setting row of the admin settings screen. */
export interface AdminSettingDTO {
  key: string;
  value: unknown;
  defaultValue: unknown;
  description: string | null;
  isDefault: boolean;
  updatedAt: string | null;
  updatedByUserId: string | null;
  /** Key prefix ("support", "business", "orders", ...) - the form group. */
  group: string;
}

function toSettingDTO(item: SettingListItem): AdminSettingDTO {
  return {
    key: item.key,
    value: item.value,
    defaultValue: item.defaultValue,
    description: item.description,
    isDefault: item.isDefault,
    updatedAt: iso(item.updatedAt),
    updatedByUserId: item.updatedByUserId,
    group: item.key.split('.')[0] ?? item.key,
  };
}

function canSeeSetting(req: FastifyRequest, key: string): boolean {
  const visibility = settingVisibility(key);
  return visibility === 'VISIBLE' || (visibility === 'SUPER_ADMIN' && isSuperAdmin(req));
}

async function visibleSettings(req: FastifyRequest): Promise<AdminSettingDTO[]> {
  const items = await listSettings();
  return items.filter((item) => item.known && canSeeSetting(req, item.key)).map(toSettingDTO);
}

const settingKeyParams = z.object({ key: z.string().trim().min(1).max(100) });
const settingBody = z.object({ value: z.unknown() }).refine((body) => body.value !== undefined, { message: 'A value is required.', path: ['value'] });

// ---------------------------------------------------------------------------------------------------
// Cities and areas
// ---------------------------------------------------------------------------------------------------

const cityInclude = {
  province: { select: { id: true, name: true, code: true } },
  _count: { select: { areas: { where: { active: true } } } },
} satisfies Prisma.CityInclude;
type CityRow = Prisma.CityGetPayload<{ include: typeof cityInclude }>;

function toAdminCityDTO(city: CityRow, totalAreas: number) {
  return { ...toCityDTO(city), sortOrder: city.sortOrder, totalAreaCount: totalAreas, updatedAt: city.updatedAt.toISOString() };
}

async function loadAdminCity(id: string) {
  const city = await prisma.city.findUnique({ where: { id }, include: cityInclude });
  if (!city) throw notFound('We could not find this city.');
  const total = await prisma.area.count({ where: { cityId: id } });
  return toAdminCityDTO(city, total);
}

function toAdminAreaDTO(area: Area) {
  return { id: area.id, cityId: area.cityId, name: area.name, slug: area.slug, active: area.active, lat: area.lat, lng: area.lng, sortOrder: area.sortOrder, updatedAt: area.updatedAt.toISOString() };
}

const cityPatchBody = z
  .object({
    status: z.enum(CityStatus).optional(),
    isPilot: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
  })
  .refine((v) => v.status !== undefined || v.isPilot !== undefined || v.sortOrder !== undefined, { message: 'Change at least one field.', path: ['status'] });

const zSlug = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, digits and dashes.')
  .max(80);

const areaCreateBody = z.object({
  name: z.string().trim().min(2).max(100),
  slug: zSlug.optional(),
  lat: zLat.nullable().optional(),
  lng: zLng.nullable().optional(),
});

const areaPatchBody = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    active: z.boolean().optional(),
    lat: zLat.nullable().optional(),
    lng: zLng.nullable().optional(),
  })
  .refine((v) => v.name !== undefined || v.active !== undefined || v.lat !== undefined || v.lng !== undefined, { message: 'Change at least one field.', path: ['name'] });

const areaParams = z.object({ id: zId, areaId: zId });

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'area'
  );
}

const areaAudit = (area: Area) => ({ name: area.name, slug: area.slug, active: area.active, lat: area.lat, lng: area.lng });

export const adminSettingsRoutes: FastifyPluginAsync = async (app) => {
  const SETTINGS = adminGuard('SETTINGS');

  // ---- settings (§17)
  app.get('/settings', { preHandler: SETTINGS }, async (req) => visibleSettings(req));

  app.put('/settings/:key', { preHandler: SETTINGS }, async (req) => {
    const { key } = parseParams(settingKeyParams, req);
    const visibility = settingVisibility(key);
    if (visibility === 'HIDDEN') throw notFound('This setting does not exist.');
    if (visibility === 'SUPER_ADMIN' && !isSuperAdmin(req)) {
      throw forbidden('Only a super admin can change this setting.', { requiredPermission: 'SUPER_ADMIN' });
    }
    const { value } = parseBody(settingBody, req);
    // Validates against SETTING_DEFINITIONS (400 on an invalid value) and writes the AuditLog row in its transaction.
    await setSetting(key, value as Prisma.InputJsonValue, authUser(req).id, { req });
    const updated = (await visibleSettings(req)).find((item) => item.key === key);
    if (!updated) throw notFound('This setting does not exist.');
    return updated;
  });

  // ---- cities (§18)
  app.get('/locations/cities', { preHandler: SETTINGS }, async () => {
    const [cities, totals] = await Promise.all([
      prisma.city.findMany({ include: cityInclude, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] }),
      prisma.area.groupBy({ by: ['cityId'], _count: { _all: true } }),
    ]);
    const totalOf = new Map(totals.map((t) => [t.cityId, t._count._all]));
    return { items: cities.map((city) => toAdminCityDTO(city, totalOf.get(city.id) ?? 0)) };
  });

  app.patch('/locations/cities/:id', { preHandler: SETTINGS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(cityPatchBody, req);
    await prisma.$transaction(async (tx) => {
      const city = await tx.city.findUnique({ where: { id }, select: { id: true, status: true, isPilot: true, sortOrder: true } });
      if (!city) throw notFound('We could not find this city.');
      const data = {
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.isPilot !== undefined ? { isPilot: body.isPilot } : {}),
        ...(body.sortOrder !== undefined ? { sortOrder: body.sortOrder } : {}),
      };
      await tx.city.update({ where: { id }, data });
      await adminAudit(req, { action: 'admin.location.city.update', entityType: 'City', entityId: id, before: { status: city.status, isPilot: city.isPilot, sortOrder: city.sortOrder }, after: data }, tx);
    });
    return loadAdminCity(id);
  });

  app.get('/locations/cities/:id/areas', { preHandler: SETTINGS }, async (req) => {
    const { id } = parseParams(idParamsSchema, req);
    const city = await prisma.city.findUnique({ where: { id }, select: { id: true } });
    if (!city) throw notFound('We could not find this city.');
    const areas = await prisma.area.findMany({ where: { cityId: id }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] });
    return { items: areas.map(toAdminAreaDTO) };
  });

  app.post('/locations/cities/:id/areas', { preHandler: SETTINGS }, async (req, reply) => {
    const { id } = parseParams(idParamsSchema, req);
    const body = parseBody(areaCreateBody, req);
    const slug = body.slug ?? slugify(body.name);
    try {
      const area = await prisma.$transaction(async (tx) => {
        const city = await tx.city.findUnique({ where: { id }, select: { id: true } });
        if (!city) throw notFound('We could not find this city.');
        const created = await tx.area.create({ data: { cityId: id, name: body.name, slug, lat: body.lat ?? null, lng: body.lng ?? null } });
        await adminAudit(req, { action: 'admin.location.area.create', entityType: 'Area', entityId: created.id, after: { cityId: id, ...areaAudit(created) } }, tx);
        return created;
      });
      return reply.code(201).send(toAdminAreaDTO(area));
    } catch (error) {
      if (isUniqueViolation(error)) throw conflict('An area with this name already exists in this city.', { fields: { slug: 'Already used in this city.' } });
      throw error;
    }
  });

  app.patch('/locations/cities/:id/areas/:areaId', { preHandler: SETTINGS }, async (req) => {
    const { id, areaId } = parseParams(areaParams, req);
    const body = parseBody(areaPatchBody, req);
    const area = await prisma.$transaction(async (tx) => {
      const before = await tx.area.findFirst({ where: { id: areaId, cityId: id } });
      if (!before) throw notFound('We could not find this area.');
      const updated = await tx.area.update({
        where: { id: areaId },
        data: {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.active !== undefined ? { active: body.active } : {}),
          ...(body.lat !== undefined ? { lat: body.lat } : {}),
          ...(body.lng !== undefined ? { lng: body.lng } : {}),
        },
      });
      await adminAudit(req, { action: 'admin.location.area.update', entityType: 'Area', entityId: areaId, before: areaAudit(before), after: areaAudit(updated) }, tx);
      return updated;
    });
    return toAdminAreaDTO(area);
  });
};
