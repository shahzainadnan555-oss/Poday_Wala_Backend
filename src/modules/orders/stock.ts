/**
 * Order-level stock reservation - OWNER: COMMERCE.
 *
 * Order.stockReleasedAt is null while the order's stock is reserved (checkout reserves it) and set once
 * it was given back (payment failure / expiry / cancellation / refund before shipping). Both directions
 * claim the flag with a conditional UPDATE first, so concurrent callers can never release or reserve the
 * same order twice. Movements are recorded by src/modules/suppliers/inventory.ts.
 */
import type { Tx } from '../../lib/db';
import { releaseReservedStock, tryReserveOrderStock, type ReserveResult } from '../suppliers/inventory';

/** Gives back an order's reserved stock once. Returns true when this call released it. */
export async function releaseOrderStock(tx: Tx, orderId: string, actorUserId: string | null, note: string): Promise<boolean> {
  const claimed = await tx.order.updateMany({ where: { id: orderId, stockReleasedAt: null }, data: { stockReleasedAt: new Date() } });
  if (claimed.count === 0) return false;
  await releaseReservedStock(tx, orderId, actorUserId, note);
  return true;
}

/** An order with its lines, for re-reservation. */
export interface ReservableOrder {
  id: string;
  stockReleasedAt: Date | null;
  items: ReadonlyArray<{ productId: string; variantId?: string | null; quantity: number }>;
}

/**
 * Re-reserves the stock of orders whose reservation was released (e.g. after a failed payment attempt).
 * All-or-nothing without aborting the transaction: on failure every order re-reserved by this call is
 * released again and `{ ok: false, productId, available }` is returned.
 */
export async function reReserveOrdersStock(tx: Tx, orders: readonly ReservableOrder[], actorUserId: string | null): Promise<ReserveResult> {
  const reserved: string[] = [];
  for (const order of orders) {
    if (!order.stockReleasedAt) continue;
    const claimed = await tx.order.updateMany({ where: { id: order.id, stockReleasedAt: { not: null } }, data: { stockReleasedAt: null } });
    if (claimed.count === 0) continue;
    const result = await tryReserveOrderStock(tx, order.id, order.items, actorUserId);
    if (!result.ok) {
      await tx.order.update({ where: { id: order.id }, data: { stockReleasedAt: new Date() } });
      for (const orderId of reserved) await releaseOrderStock(tx, orderId, actorUserId, 'Reservation rolled back (another item was out of stock)');
      return result;
    }
    reserved.push(order.id);
  }
  return { ok: true };
}
