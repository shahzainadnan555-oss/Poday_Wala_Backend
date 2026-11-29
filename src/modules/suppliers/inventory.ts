/**
 * Stock movements - OWNER: COMMERCE.
 *
 * Every stock change goes through a single conditional SQL UPDATE (no read-modify-write), so concurrent
 * checkouts can never oversell: `stockQuantity >= qty` is re-checked by PostgreSQL on the locked row.
 * Each change writes an InventoryMovement (delta, balanceAfter, reason, ref) for the audit trail.
 * Quantities are rounded to 3 decimals in SQL to keep float stock levels clean.
 *
 * Order reservations are tracked per order through InventoryMovements with refType "Order" and
 * refId = order id; releasing an order gives back exactly the net reserved quantity.
 *
 * Sizes (ProductVariant): a line with a variantId takes / gives the VARIANT's stock (conditional update on the
 * variant row) and re-totals the product's stockQuantity (= Σ active variant stock), so both stay in sync. Movements then carry the variantId.
 */
import type { InventoryReason, Tx } from '../../lib/db';
import { QTY_EPSILON, roundQty } from './rules';

/** InventoryMovement.refType for order reservations. */
export const ORDER_REF_TYPE = 'Order';

interface StockRow {
  stockQuantity: number;
}

/** Atomically takes `quantity` from a tracked product's stock. Returns the new balance, or null when there is not enough. */
async function takeStock(tx: Tx, productId: string, quantity: number): Promise<number | null> {
  const rows = await tx.$queryRaw<StockRow[]>`
    UPDATE "Product"
       SET "stockQuantity" = ROUND(("stockQuantity" - ${quantity}::double precision)::numeric, 3)::double precision,
           "updatedAt" = NOW()
     WHERE "id" = ${productId}::uuid
       AND "trackInventory" = true
       AND "stockQuantity" >= ${quantity}::double precision - ${QTY_EPSILON}::double precision
     RETURNING "stockQuantity"`;
  return rows[0]?.stockQuantity ?? null;
}

/** Locks the product row so concurrent changes to different sizes of one product re-total its stock one at a time. */
async function lockProductRow(tx: Tx, productId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Product" WHERE "id" = ${productId}::uuid FOR UPDATE`;
}

/** Atomically takes `quantity` from a tracked product's size. Returns the size's new balance, or null when there is not enough. */
async function takeVariantStock(tx: Tx, productId: string, variantId: string, quantity: number): Promise<number | null> {
  await lockProductRow(tx, productId);
  const rows = await tx.$queryRaw<StockRow[]>`
    UPDATE "ProductVariant" AS v
       SET "stockQuantity" = ROUND((v."stockQuantity" - ${quantity}::double precision)::numeric, 3)::double precision,
           "updatedAt" = NOW()
      FROM "Product" AS p
     WHERE v."id" = ${variantId}::uuid
       AND v."productId" = ${productId}::uuid
       AND p."id" = v."productId"
       AND p."trackInventory" = true
       AND v."stockQuantity" >= ${quantity}::double precision - ${QTY_EPSILON}::double precision
     RETURNING v."stockQuantity"`;
  const balance = rows[0]?.stockQuantity ?? null;
  if (balance !== null) await syncProductStockTotal(tx, productId);
  return balance;
}

/** Atomically adds `quantity` back to a size's stock. Returns the size's new balance (null when the size is gone). */
async function giveVariantStock(tx: Tx, productId: string, variantId: string, quantity: number): Promise<number | null> {
  await lockProductRow(tx, productId);
  const rows = await tx.$queryRaw<StockRow[]>`
    UPDATE "ProductVariant"
       SET "stockQuantity" = ROUND(("stockQuantity" + ${quantity}::double precision)::numeric, 3)::double precision,
           "updatedAt" = NOW()
     WHERE "id" = ${variantId}::uuid AND "productId" = ${productId}::uuid
     RETURNING "stockQuantity"`;
  const balance = rows[0]?.stockQuantity ?? null;
  if (balance !== null) await syncProductStockTotal(tx, productId);
  return balance;
}

/** Keeps Product.stockQuantity = Σ ACTIVE variant stock after a variant stock change (no-op without active sizes). */
async function syncProductStockTotal(tx: Tx, productId: string): Promise<void> {
  await tx.$executeRaw`
    UPDATE "Product" AS p
       SET "stockQuantity" = ROUND(s.total::numeric, 3)::double precision,
           "updatedAt" = NOW()
      FROM (SELECT COALESCE(SUM("stockQuantity"), 0) AS total, COUNT(*) AS n
              FROM "ProductVariant" WHERE "productId" = ${productId}::uuid AND "active" = true) AS s
     WHERE p."id" = ${productId}::uuid AND s.n > 0`;
}

/** Atomically adds `quantity` back to a product's stock (tracked or not). Returns the new balance. */
async function giveStock(tx: Tx, productId: string, quantity: number): Promise<number | null> {
  const rows = await tx.$queryRaw<StockRow[]>`
    UPDATE "Product"
       SET "stockQuantity" = ROUND(("stockQuantity" + ${quantity}::double precision)::numeric, 3)::double precision,
           "updatedAt" = NOW()
     WHERE "id" = ${productId}::uuid
     RETURNING "stockQuantity"`;
  return rows[0]?.stockQuantity ?? null;
}

/** A line to reserve. */
export interface ReserveLine {
  productId: string;
  /** The ordered size (its stock is reserved instead of the product's). */
  variantId?: string | null;
  quantity: number;
}

/** Result of {@link tryReserveOrderStock}. */
export type ReserveResult = { ok: true } | { ok: false; productId: string; variantId?: string | null; available: number };

/**
 * Reserves stock for every line of an order (tracked products only) and records ORDER_RESERVED movements.
 * All-or-nothing WITHOUT aborting the transaction: on the first line that cannot be reserved, the lines
 * already taken in this call are given back (compensating ORDER_RELEASED movements) and `{ ok: false }`
 * is returned, so callers inside someone else's transaction (payment callbacks) can react safely.
 */
export async function tryReserveOrderStock(tx: Tx, orderId: string, lines: readonly ReserveLine[], actorUserId: string | null): Promise<ReserveResult> {
  const taken: Array<{ productId: string; variantId: string | null; quantity: number }> = [];
  for (const line of lines) {
    const quantity = roundQty(line.quantity);
    const variantId = line.variantId ?? null;
    const product = await tx.product.findUnique({ where: { id: line.productId }, select: { trackInventory: true, stockQuantity: true } });
    if (!product) return compensate(tx, orderId, taken, actorUserId, { ok: false, productId: line.productId, variantId, available: 0 });
    if (!product.trackInventory) continue;
    const balance = variantId ? await takeVariantStock(tx, line.productId, variantId, quantity) : await takeStock(tx, line.productId, quantity);
    if (balance === null) {
      const current = variantId
        ? await tx.productVariant.findUnique({ where: { id: variantId }, select: { stockQuantity: true } })
        : await tx.product.findUnique({ where: { id: line.productId }, select: { stockQuantity: true } });
      return compensate(tx, orderId, taken, actorUserId, { ok: false, productId: line.productId, variantId, available: Math.max(0, current?.stockQuantity ?? 0) });
    }
    taken.push({ productId: line.productId, variantId, quantity });
    await tx.inventoryMovement.create({
      data: {
        productId: line.productId,
        variantId,
        delta: -quantity,
        balanceAfter: balance,
        reason: 'ORDER_RESERVED',
        refType: ORDER_REF_TYPE,
        refId: orderId,
        actorUserId,
        note: 'Reserved for an order',
      },
    });
  }
  return { ok: true };
}

async function compensate(
  tx: Tx,
  orderId: string,
  taken: ReadonlyArray<{ productId: string; variantId: string | null; quantity: number }>,
  actorUserId: string | null,
  result: ReserveResult,
): Promise<ReserveResult> {
  for (const line of taken) {
    const balance = line.variantId ? await giveVariantStock(tx, line.productId, line.variantId, line.quantity) : await giveStock(tx, line.productId, line.quantity);
    await tx.inventoryMovement.create({
      data: {
        productId: line.productId,
        variantId: line.variantId,
        delta: line.quantity,
        balanceAfter: balance,
        reason: 'ORDER_RELEASED',
        refType: ORDER_REF_TYPE,
        refId: orderId,
        actorUserId,
        note: 'Reservation rolled back (another item was out of stock)',
      },
    });
  }
  return result;
}

/**
 * Gives back everything still reserved for an order (net of its ORDER_RESERVED / ORDER_RELEASED
 * movements) and records ORDER_RELEASED movements. Idempotent: returns false when nothing was reserved.
 */
export async function releaseReservedStock(tx: Tx, orderId: string, actorUserId: string | null, note: string): Promise<boolean> {
  const sums = await tx.inventoryMovement.groupBy({
    by: ['productId', 'variantId'],
    where: { refType: ORDER_REF_TYPE, refId: orderId, reason: { in: ['ORDER_RESERVED', 'ORDER_RELEASED'] } },
    _sum: { delta: true },
  });
  let released = false;
  for (const row of sums) {
    const net = roundQty(row._sum.delta ?? 0);
    if (net >= -QTY_EPSILON) continue;
    const quantity = -net;
    // A size that was deleted meanwhile (variantId SET NULL) falls back to product-level stock.
    const balance = row.variantId ? await giveVariantStock(tx, row.productId, row.variantId, quantity) : await giveStock(tx, row.productId, quantity);
    await tx.inventoryMovement.create({
      data: {
        productId: row.productId,
        variantId: row.variantId,
        delta: quantity,
        balanceAfter: balance,
        reason: 'ORDER_RELEASED',
        refType: ORDER_REF_TYPE,
        refId: orderId,
        actorUserId,
        note,
      },
    });
    released = true;
  }
  return released;
}

/** Result of a staff stock change. */
export interface StockChange {
  previous: number;
  balance: number;
  delta: number;
  movementId: string;
}

/**
 * Staff stock update: `set` an absolute level or `adjust` by a delta (never below zero). The product
 * row is locked (FOR UPDATE) so the change serialises with concurrent reservations.
 */
export async function changeStock(
  tx: Tx,
  input: { productId: string; variantId?: string | null; mode: 'set' | 'adjust'; quantity: number; reason: InventoryReason; note: string; actorUserId: string },
): Promise<StockChange | { error: 'NEGATIVE'; current: number }> {
  const variantId = input.variantId ?? null;
  // Lock the product row first (also for sizes) so the change serialises with reservations of any size.
  const productRows = await tx.$queryRaw<StockRow[]>`SELECT "stockQuantity" FROM "Product" WHERE "id" = ${input.productId}::uuid FOR UPDATE`;
  const rows = variantId
    ? await tx.$queryRaw<StockRow[]>`SELECT "stockQuantity" FROM "ProductVariant" WHERE "id" = ${variantId}::uuid AND "productId" = ${input.productId}::uuid FOR UPDATE`
    : productRows;
  const current = rows[0]?.stockQuantity ?? 0;
  const target = roundQty(input.mode === 'set' ? input.quantity : current + input.quantity);
  if (target < -QTY_EPSILON) return { error: 'NEGATIVE', current };
  const balance = Math.max(0, target);
  const delta = roundQty(balance - current);
  if (variantId) {
    await tx.productVariant.update({ where: { id: variantId }, data: { stockQuantity: balance } });
    await syncProductStockTotal(tx, input.productId);
  } else {
    await tx.product.update({ where: { id: input.productId }, data: { stockQuantity: balance } });
  }
  const movement = await tx.inventoryMovement.create({
    data: {
      productId: input.productId,
      variantId,
      delta,
      balanceAfter: balance,
      reason: input.reason,
      refType: 'Staff',
      refId: input.actorUserId,
      actorUserId: input.actorUserId,
      note: input.note,
    },
    select: { id: true },
  });
  return { previous: current, balance, delta, movementId: movement.id };
}
