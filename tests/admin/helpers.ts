/**
 * Admin test helpers (WS2, shared by every tests/admin/*.test.ts). Re-exports the PROJECTS `Api` wrapper.
 *
 *   const app = await buildTestApp(); const api = new Api(app);
 *   await resetDb(); const house = await createHouse();
 *   const ops = await createStaff(['PROJECTS']);           // ADMIN + permissions, ACTIVE, verified email
 *   await api.ok(ops, 'GET', '/api/v1/admin/projects');
 *   expect((await api.call(ops, 'GET', '/api/v1/admin/orders')).statusCode).toBe(403);
 */
import type { AdminPermission, User } from '../../src/lib/db';
import { createUser, type CreateUserOptions } from '../helpers';

export { Api, uploadMedia } from '../projects/helpers';

/** A staff login: roles [ADMIN] (+ CUSTOMER) with the given permissions. */
export async function createStaff(permissions: AdminPermission[], options: CreateUserOptions = {}): Promise<User> {
  return createUser({ roles: ['ADMIN', 'CUSTOMER'], activeRole: 'ADMIN', adminPermissions: permissions, phoneVerified: true, ...options });
}

/** A SUPER_ADMIN staff login. */
export async function createSuperAdmin(options: CreateUserOptions = {}): Promise<User> {
  return createStaff(['SUPER_ADMIN'], options);
}

/** Every AdminPermission except SUPER_ADMIN (for permission-matrix loops). */
export const OFFICE_PERMISSIONS: readonly AdminPermission[] = ['CATALOG', 'PROJECTS', 'ORDERS', 'FINANCE', 'SUPPORT', 'MARKETING', 'AI', 'SETTINGS', 'USERS'];
