/**
 * House fan-out - OWNER: ENGAGEMENT (single-vendor, docs/SINGLE_VENDOR_PLAN.md §1.9).
 *
 * Nobody signs in as the internal "house" user (it owns the Poday Wala store and team records). When a
 * notification is addressed to it, notify()/notifyMany() deliver it to the staff who handle that kind of
 * work instead, with the deep link rewritten to the admin app:
 *
 *   category PROJECTS → admins with PROJECTS (+ the project's assigned staff member)
 *   category ORDERS   → admins with ORDERS
 *   category PAYMENTS → admins with FINANCE
 *   REVIEW_* types    → admins with CATALOG (reviews moderation)
 *   anything else     → nobody (the house user never receives notices)
 *
 * SUPER_ADMIN staff are always included. This is a safety net: the main callers (projects, orders) also
 * address staff directly.
 */
import { prisma, type AdminPermission, type NotificationCategory } from '../../lib/db';
import { logger } from '../../lib/logger';

/** Route rewrites for staff, in order (first match wins). `:id` captures one path segment. */
const ROUTE_REWRITES: Array<{ pattern: RegExp; to: (id: string) => string }> = [
  { pattern: /^\/pro\/lead\/([^/?#]+)/, to: (id) => `/admin/requests/${id}` },
  { pattern: /^\/pro\/quote\/([^/?#]+)/, to: (id) => `/admin/requests/${id}` },
  { pattern: /^\/pro\/job\/([^/?#]+)/, to: (id) => `/admin/jobs/${id}` },
  { pattern: /^\/supplier\/order\/([^/?#]+)/, to: (id) => `/admin/orders/${id}` },
  { pattern: /^\/pro\/earnings(?:[/?#]|$)/, to: () => '/admin/payments' },
  { pattern: /^\/supplier\/sales(?:[/?#]|$)/, to: () => '/admin/payments' },
  { pattern: /^\/chat\/([^/?#]+)/, to: (id) => `/admin/messages/${id}` },
  { pattern: /^\/project\/([^/?#]+)/, to: (id) => `/admin/requests/${id}` },
  { pattern: /^\/quotation\/([^/?#]+)/, to: () => '/admin/requests' },
  { pattern: /^\/booking\/([^/?#]+)/, to: (id) => `/admin/jobs/${id}` },
  { pattern: /^\/order\/([^/?#]+)/, to: (id) => `/admin/orders/${id}` },
  { pattern: /^\/reviews(?:[/?#]|$)/, to: () => '/admin/reviews' },
  { pattern: /^\/support\/([^/?#]+)/, to: (id) => `/admin/support/${id}` },
];

/**
 * The staff (admin app) route for a route that was meant for the house user. Admin routes are kept;
 * unknown routes fall back to the matching admin section (or the admin dashboard).
 */
export function rewriteHouseRoute(route: unknown, category: NotificationCategory): string {
  if (typeof route === 'string' && route.startsWith('/admin')) return route;
  if (typeof route === 'string') {
    for (const rule of ROUTE_REWRITES) {
      const match = rule.pattern.exec(route);
      if (match) return rule.to(match[1] ?? '');
    }
  }
  switch (category) {
    case 'PROJECTS':
      return '/admin/requests';
    case 'ORDERS':
      return '/admin/orders';
    case 'PAYMENTS':
      return '/admin/payments';
    default:
      return '/admin';
  }
}

/** Which staff permissions receive a house notice of this type / category (empty = nobody). */
export function houseFanoutPermissions(type: string, category: NotificationCategory): AdminPermission[] {
  if (type.startsWith('REVIEW_')) return ['CATALOG'];
  switch (category) {
    case 'PROJECTS':
      return ['PROJECTS'];
    case 'ORDERS':
      return ['ORDERS'];
    case 'PAYMENTS':
      return ['FINANCE'];
    default:
      return [];
  }
}

/** Active staff (ADMIN role) holding one of `permissions` or SUPER_ADMIN. */
export async function staffUserIds(permissions: readonly AdminPermission[]): Promise<string[]> {
  if (permissions.length === 0) return [];
  const rows = await prisma.user.findMany({
    where: { status: 'ACTIVE', roles: { has: 'ADMIN' }, adminPermissions: { hasSome: ['SUPER_ADMIN', ...permissions] } },
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

/** The staff member assigned to the project of a notice (data.projectId, or the project of data.bookingId). */
async function assignedStaffFor(data: Record<string, unknown> | undefined): Promise<string | null> {
  const projectId = typeof data?.projectId === 'string' ? data.projectId : null;
  const bookingId = typeof data?.bookingId === 'string' ? data.bookingId : null;
  try {
    if (projectId) {
      const project = await prisma.project.findUnique({ where: { id: projectId }, select: { assignedStaffUserId: true } });
      return project?.assignedStaffUserId ?? null;
    }
    if (bookingId) {
      const booking = await prisma.booking.findUnique({ where: { id: bookingId }, select: { project: { select: { assignedStaffUserId: true } } } });
      return booking?.project.assignedStaffUserId ?? null;
    }
  } catch (error) {
    logger.warn({ err: error }, 'Could not resolve the assigned staff member of a house notice');
  }
  return null;
}

/** Staff who receive a notice that was addressed to the house user. */
export async function houseFanoutRecipients(content: { type: string; category: NotificationCategory; data?: Record<string, unknown> }): Promise<string[]> {
  const permissions = houseFanoutPermissions(content.type, content.category);
  if (permissions.length === 0) return [];
  const [staff, assigned] = await Promise.all([
    staffUserIds(permissions),
    content.category === 'PROJECTS' ? assignedStaffFor(content.data) : Promise.resolve(null),
  ]);
  if (assigned) {
    const user = await prisma.user.findFirst({ where: { id: assigned, status: 'ACTIVE', roles: { has: 'ADMIN' } }, select: { id: true } });
    if (user) staff.push(user.id);
  }
  return [...new Set(staff)];
}
