/**
 * House fan-out (docs/SINGLE_VENDOR_PLAN.md §1.9): a notice addressed to the internal house user is delivered
 * to the staff who handle it instead (PROJECTS / ORDERS / FINANCE / CATALOG, SUPER_ADMIN always), with the
 * deep link rewritten to the admin app. The house user itself never receives notices.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { prisma, type AdminPermission } from '../../src/lib/db';
import { generateRef } from '../../src/lib/refs';
import { rewriteHouseRoute } from '../../src/modules/notifications/house-fanout';
import { notify, notifyMany, notifyTemplate } from '../../src/modules/notifications/service';
import { createHouse, createUser, getCity, resetDb } from '../helpers';

async function staff(permissions: AdminPermission[]) {
  return createUser({ roles: ['ADMIN'], activeRole: 'ADMIN', adminPermissions: permissions });
}

describe('house fan-out', () => {
  beforeEach(async () => {
    await resetDb();
  });

  it('routes a PROJECTS notice for the house user to PROJECTS staff (+ assigned staff), with the /admin route', async () => {
    const house = await createHouse();
    const projects = await staff(['PROJECTS']);
    const orders = await staff(['ORDERS']);
    const superAdmin = await staff(['SUPER_ADMIN']);
    const assigned = await staff(['SUPPORT']);
    const fieldOnly = await staff(['FIELD_TEAM']);
    const customer = await createUser();
    const city = await getCity('islamabad');
    const project = await prisma.project.create({
      data: { ref: generateRef('PRJ'), customerId: customer.id, title: 'Lawn', cityId: city.id, status: 'SUBMITTED', assignedStaffUserId: assigned.id },
    });

    const id = await notify({
      userId: house.userId,
      type: 'NEW_LEAD',
      title: 'New project lead',
      body: 'A customer needs help.',
      data: { route: `/pro/lead/${project.id}`, projectId: project.id },
      category: 'PROJECTS',
    });
    expect(id).not.toBeNull();
    expect(await prisma.notification.count({ where: { userId: house.userId } })).toBe(0);
    const rows = await prisma.notification.findMany({ where: { type: 'NEW_LEAD' } });
    expect(new Set(rows.map((row) => row.userId))).toEqual(new Set([projects.id, superAdmin.id, assigned.id]));
    for (const row of rows) expect(row.data).toMatchObject({ route: `/admin/requests/${project.id}`, projectId: project.id });
    expect(rows.map((row) => row.userId)).not.toContain(orders.id);
    expect(rows.map((row) => row.userId)).not.toContain(fieldOnly.id);
  });

  it('routes ORDERS notices to ORDERS staff and PAYMENTS notices to FINANCE staff; customers keep their own copy', async () => {
    const house = await createHouse();
    const orders = await staff(['ORDERS']);
    const finance = await staff(['FINANCE']);
    const projects = await staff(['PROJECTS']);
    const customer = await createUser();
    const orderId = '01900000-0000-7000-8000-0000000000aa';

    const count = await notifyMany([house.userId, customer.id], {
      type: 'ORDER_UPDATE',
      title: 'Order update',
      body: 'Something changed.',
      data: { route: `/supplier/order/${orderId}`, orderId },
      category: 'ORDERS',
    });
    expect(count).toBe(2);
    const customerRow = await prisma.notification.findFirstOrThrow({ where: { userId: customer.id } });
    expect(customerRow.data).toMatchObject({ route: `/supplier/order/${orderId}` });
    const staffRow = await prisma.notification.findFirstOrThrow({ where: { userId: orders.id } });
    expect(staffRow.data).toMatchObject({ route: `/admin/orders/${orderId}` });
    expect(await prisma.notification.count({ where: { userId: { in: [finance.id, projects.id, house.userId] } } })).toBe(0);

    await notify({ userId: house.userId, type: 'PAYOUT_INFO', title: 'Payment', body: 'Paid.', data: { route: '/supplier/sales' }, category: 'PAYMENTS' });
    const financeRow = await prisma.notification.findFirstOrThrow({ where: { userId: finance.id } });
    expect(financeRow.data).toMatchObject({ route: '/admin/payments' });

    // A catalogued staff template addressed to the house user goes to ORDERS staff with its admin route.
    await notifyTemplate('NEW_ORDER', house.userId, { orderId, orderRef: 'PW-ORD-ABC123', total: 1500 });
    const newOrder = await prisma.notification.findFirstOrThrow({ where: { userId: orders.id, type: 'NEW_ORDER' } });
    expect(newOrder.data).toMatchObject({ route: `/admin/orders/${orderId}` });
  });

  it('does not notify a staff member twice when they are also addressed directly; ACCOUNT notices to the house go nowhere', async () => {
    const house = await createHouse();
    const orders = await staff(['ORDERS']);
    await notifyMany([house.userId, orders.id], { type: 'NEW_ORDER', title: 'New paid order', body: 'Confirm it.', data: { route: '/admin/orders/x' }, category: 'ORDERS' });
    expect(await prisma.notification.count({ where: { userId: orders.id } })).toBe(1);

    expect(await notify({ userId: house.userId, type: 'SECURITY_ALERT', title: 'Sign-in', body: 'New sign-in.', category: 'ACCOUNT' })).toBeNull();
    expect(await prisma.notification.count({ where: { type: 'SECURITY_ALERT' } })).toBe(0);
  });

  it('rewrites the plan route table', () => {
    expect(rewriteHouseRoute('/pro/lead/p1', 'PROJECTS')).toBe('/admin/requests/p1');
    expect(rewriteHouseRoute('/pro/job/b1', 'PROJECTS')).toBe('/admin/jobs/b1');
    expect(rewriteHouseRoute('/supplier/order/o1', 'ORDERS')).toBe('/admin/orders/o1');
    expect(rewriteHouseRoute('/pro/earnings', 'PAYMENTS')).toBe('/admin/payments');
    expect(rewriteHouseRoute('/supplier/sales', 'PAYMENTS')).toBe('/admin/payments');
    expect(rewriteHouseRoute('/chat/c1', 'PROJECTS')).toBe('/admin/messages/c1');
    expect(rewriteHouseRoute('/admin/jobs/b2', 'PROJECTS')).toBe('/admin/jobs/b2');
    expect(rewriteHouseRoute(undefined, 'ORDERS')).toBe('/admin/orders');
  });
});
