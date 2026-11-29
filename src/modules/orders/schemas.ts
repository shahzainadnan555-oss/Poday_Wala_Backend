/**
 * Request schemas for /api/v1/orders/** and /api/v1/supplier/orders/** - OWNER: COMMERCE.
 */
import { z } from 'zod';

import { OrderGroupStatus, OrderStatus } from '../../lib/db';
import { pageQuerySchema, zCsv, zId, zRupees } from '../../lib/http';

const zDiscountCode = z
  .string()
  .trim()
  .max(40)
  .transform((value) => value.toUpperCase())
  .optional()
  .transform((value) => (value ? value : undefined));

/** POST /api/v1/orders/checkout/preview */
export const checkoutPreviewSchema = z.object({
  addressId: zId,
  discountCode: zDiscountCode,
});
export type CheckoutPreviewInput = z.output<typeof checkoutPreviewSchema>;

/** POST /api/v1/orders/checkout (+ Idempotency-Key header) */
export const checkoutSchema = z.object({
  addressId: zId,
  discountCode: zDiscountCode,
  /** Delivery instructions for the suppliers (gate code, landmark, …). */
  notes: z
    .string()
    .trim()
    .max(500, 'Use at most 500 characters.')
    .optional()
    .transform((value) => (value ? value : undefined)),
  /** Total shown on the preview; when it no longer matches, checkout answers 409 CHECKOUT_CHANGED. */
  expectedTotal: zRupees.optional(),
});
export type CheckoutInput = z.output<typeof checkoutSchema>;

const zOrderStatusList = zCsv.pipe(z.array(z.enum(OrderStatus)).max(10));
const zGroupStatusList = zCsv.pipe(z.array(z.enum(OrderGroupStatus)).max(6));

/** GET /api/v1/orders */
export const customerOrdersQuerySchema = pageQuerySchema.extend({
  /** Comma-separated OrderStatus list: checkouts containing at least one order in these statuses. */
  status: zOrderStatusList.optional(),
  /** Comma-separated OrderGroupStatus list. */
  groupStatus: zGroupStatusList.optional(),
});

/** POST /api/v1/orders/:id/cancel */
export const cancelOrderSchema = z.object({
  reason: z.string().trim().min(3, 'Tell us why you are cancelling (at least 3 characters).').max(500),
});

/** GET /api/v1/supplier/orders */
export const supplierOrdersQuerySchema = pageQuerySchema.extend({
  /** Comma-separated OrderStatus list (default: every paid order). */
  status: zOrderStatusList.optional(),
  /** Order reference search, e.g. "PW-ORD-7K3D" or "7K3D". */
  q: z.string().trim().max(40).optional(),
});

/** Statuses a supplier can move an order to. */
export const SUPPLIER_TARGET_STATUSES = ['CONFIRMED', 'PROCESSING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'] as const;

/** POST /api/v1/supplier/orders/:id/status */
export const supplierOrderStatusSchema = z
  .object({
    status: z.enum(SUPPLIER_TARGET_STATUSES),
    /** Shown to the customer. Required (min 5 characters) when cancelling. */
    note: z
      .string()
      .trim()
      .max(500)
      .optional()
      .transform((value) => (value ? value : undefined)),
    /** Optional new delivery estimate (YYYY-MM-DD, Asia/Karachi) when confirming / processing / dispatching. */
    estimatedDeliveryDate: z.iso.date().optional(),
  })
  .superRefine((value, ctx) => {
    if (value.status === 'CANCELLED' && (!value.note || value.note.length < 5)) {
      ctx.addIssue({ code: 'custom', path: ['note'], message: 'Tell the customer why the order is cancelled (at least 5 characters).' });
    }
  });
export type SupplierOrderStatusInput = z.output<typeof supplierOrderStatusSchema>;
