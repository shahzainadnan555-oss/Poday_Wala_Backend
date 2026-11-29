/**
 * Order notifications - OWNER: WS2. Category ORDERS; deep links:
 *   customer → /order/<orderId>   Poday Wala staff (ORDERS) → /admin/orders/<orderId>
 * SINGLE-VENDOR: store-side notices go to staff with the ORDERS permission (and SUPER_ADMIN), never to a store owner.
 *
 * notify() must run after the business transaction commits. Payment purpose callbacks run inside the
 * PAYMENTS transaction, so they use {@link whenCommitted}: it polls a cheap probe (outside the
 * transaction) until the change is visible and only then notifies; if the transaction rolled back the
 * probe never passes and nothing is sent.
 */
import { prisma, type OrderStatus } from '../../lib/db';
import { logger } from '../../lib/logger';
import { formatPKR } from '../../lib/money';
import { notify, notifyMany } from '../notifications/service';

const RETRY_DELAYS_MS = [50, 150, 300, 600, 1000, 2000, 3000, 5000, 8000, 10_000];

/** Runs `action` once `probe` sees the committed change (polls ~30 s, then gives up). Never throws. */
export function whenCommitted(label: string, probe: () => Promise<boolean>, action: () => Promise<void>): void {
  let attempt = 0;
  const tick = async (): Promise<void> => {
    try {
      if (await probe()) {
        await action();
        return;
      }
    } catch (error) {
      logger.warn({ err: error, label }, 'Post-commit action failed');
      return;
    }
    attempt += 1;
    const delay = RETRY_DELAYS_MS[attempt];
    if (delay === undefined) {
      logger.info({ label }, 'Post-commit action skipped: the change was never committed');
      return;
    }
    setTimeout(() => void tick(), delay).unref();
  };
  setTimeout(() => void tick(), RETRY_DELAYS_MS[0]).unref();
}

/** Customer-facing wording of each status change made by Poday Wala staff or the system. */
const CUSTOMER_STATUS_TEXT: Partial<Record<OrderStatus, { title: string; body: (ref: string, seller: string) => string }>> = {
  CONFIRMED: { title: 'Order confirmed', body: (ref) => `Poday Wala confirmed your order ${ref}.` },
  PROCESSING: { title: 'Order being prepared', body: (ref) => `Poday Wala is preparing your order ${ref}.` },
  OUT_FOR_DELIVERY: { title: 'Out for delivery', body: (ref) => `Your order ${ref} is out for delivery.` },
  DELIVERED: {
    title: 'Order delivered',
    body: (ref) => `Your order ${ref} was delivered. Please confirm you received everything.`,
  },
  COMPLETED: { title: 'Order completed', body: (ref) => `Your order ${ref} is complete. Thank you for shopping on Poday Wala.` },
};

/** Notifies the customer about a status change. */
export async function notifyCustomerStatus(order: { id: string; ref: string; customerId: string; supplierName: string }, status: OrderStatus): Promise<void> {
  const text = CUSTOMER_STATUS_TEXT[status];
  if (!text) return;
  await notify({
    userId: order.customerId,
    type: `ORDER_${status}`,
    title: text.title,
    body: text.body(order.ref, order.supplierName),
    data: { route: `/order/${order.id}`, orderId: order.id, status },
    category: 'ORDERS',
  });
}

/** Customer: an order was cancelled by Poday Wala (paid orders are refunded). */
export async function notifyCustomerCancelled(order: { id: string; ref: string; customerId: string; supplierName: string; total: number }, reason: string, refunded: boolean): Promise<void> {
  await notify({
    userId: order.customerId,
    type: 'ORDER_CANCELLED',
    title: 'Order cancelled',
    body: `Poday Wala cancelled your order ${order.ref}: ${reason}${refunded ? ` A full refund of ${formatPKR(order.total)} has been requested.` : ''}`,
    data: { route: `/order/${order.id}`, orderId: order.id, status: refunded ? 'REFUND_PENDING' : 'CANCELLED' },
    category: 'ORDERS',
  });
}

/** Active staff with ORDERS (or SUPER_ADMIN). */
export async function orderStaffIds(): Promise<string[]> {
  const admins = await prisma.user.findMany({
    where: { roles: { has: 'ADMIN' }, status: 'ACTIVE', adminPermissions: { hasSome: ['SUPER_ADMIN', 'ORDERS'] } },
    select: { id: true },
  });
  return admins.map((admin) => admin.id);
}

/** Staff (ORDERS): something happened to an order (route /admin/orders/:id). Never throws. */
export async function notifyOrderStaff(order: { id: string; ref: string }, type: string, title: string, body: string): Promise<void> {
  try {
    const ids = await orderStaffIds();
    if (ids.length === 0) return;
    await notifyMany(ids, { type, title, body, data: { route: `/admin/orders/${order.id}`, orderId: order.id }, category: 'ORDERS' });
  } catch (error) {
    logger.warn({ err: error, orderId: order.id }, 'Could not notify order staff');
  }
}

/** Legacy name: store-side order notices now go to Poday Wala staff ({@link notifyOrderStaff}); `supplierUserId` is ignored. */
export async function notifySupplier(order: { id: string; ref: string; supplierUserId?: string }, type: string, title: string, body: string): Promise<void> {
  await notifyOrderStaff(order, type, title, body);
}

/** Admins with ORDERS / FINANCE / SUPER_ADMIN permission (for manual refund work). */
export async function financeAdminIds(): Promise<string[]> {
  const admins = await prisma.user.findMany({
    where: { roles: { has: 'ADMIN' }, status: 'ACTIVE', adminPermissions: { hasSome: ['SUPER_ADMIN', 'FINANCE', 'ORDERS'] } },
    select: { id: true },
  });
  return admins.map((admin) => admin.id);
}
