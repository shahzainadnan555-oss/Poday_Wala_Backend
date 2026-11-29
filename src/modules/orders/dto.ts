/**
 * Order DTOs - OWNER: COMMERCE. Money is whole PKR; dates are ISO-8601 UTC strings.
 */
import type {
  CommissionStatus,
  OrderGroupStatus,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  RefundStatus,
} from '../../lib/db';
import { applyBps } from '../../lib/money';
import { mediaUrl } from '../media/service';
import { productImagesInclude, supplierSummarySelect, toSupplierSummaryDTO, type SupplierSummaryDTO } from '../suppliers/dto';
import { colorHexOf } from '../suppliers/colors';
import { variantDisplayName } from '../suppliers/variants';

/** The delivery address frozen at checkout (OrderGroup.addressSnapshot). */
export interface AddressSnapshotDTO {
  addressId: string | null;
  label: string | null;
  contactName: string;
  /** E.164 */
  contactPhone: string;
  line1: string;
  line2: string | null;
  areaId: string | null;
  areaName: string | null;
  cityId: string;
  cityName: string;
  postalCode: string | null;
  lat: number | null;
  lng: number | null;
  notes: string | null;
}

/** Reads a stored address snapshot defensively. */
export function readAddressSnapshot(value: Prisma.JsonValue, fallbackCityId: string): AddressSnapshotDTO {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const str = (key: string): string | null => (typeof raw[key] === 'string' ? (raw[key] as string) : null);
  const num = (key: string): number | null => (typeof raw[key] === 'number' ? (raw[key] as number) : null);
  return {
    addressId: str('addressId'),
    label: str('label'),
    contactName: str('contactName') ?? '',
    contactPhone: str('contactPhone') ?? '',
    line1: str('line1') ?? '',
    line2: str('line2'),
    areaId: str('areaId'),
    areaName: str('areaName'),
    cityId: str('cityId') ?? fallbackCityId,
    cityName: str('cityName') ?? '',
    postalCode: str('postalCode'),
    lat: num('lat'),
    lng: num('lng'),
    notes: str('notes'),
  };
}

/** Prisma include for order items with a product thumbnail. */
export const orderItemsInclude = {
  orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  include: { product: { select: { id: true, images: { ...productImagesInclude, take: 1 } } } },
} satisfies Prisma.Order$itemsArgs;

/** Prisma include for order summaries. */
export const orderSummaryInclude = {
  supplier: { select: supplierSummarySelect },
  items: orderItemsInclude,
} satisfies Prisma.OrderInclude;

type OrderItemRow = Prisma.OrderItemGetPayload<{ include: (typeof orderItemsInclude)['include'] }>;
/** An order loaded with {@link orderSummaryInclude}. */
export type OrderSummaryRow = Prisma.OrderGetPayload<{ include: typeof orderSummaryInclude }>;

/** One ordered product (price / name / unit snapshots). */
export interface OrderItemDTO {
  id: string;
  productId: string;
  productName: string;
  /** The size ordered (snapshot), null for products without sizes. */
  variantId: string | null;
  /** e.g. "Medium" - kept even if the supplier renames or removes the size later. */
  variantLabel: string | null;
  /** The colour ordered (snapshot), e.g. "Pink"; null for products without colours. */
  color: string | null;
  /** Swatch for `color` (#RRGGBB from the palette), null when unknown. */
  colorHex: string | null;
  /** "Bougainvillea · Medium · Pink" (product name when there is no size / colour). */
  displayName: string;
  unitLabel: string;
  /** Price per unit charged at checkout (the size's price when there is one). */
  unitPrice: number;
  quantity: number;
  lineTotal: number;
  deliveryCharge: number;
  imageUrl: string | null;
  productRoute: string;
}

export function toOrderItemDTO(item: OrderItemRow): OrderItemDTO {
  const image = item.product.images[0];
  return {
    id: item.id,
    productId: item.productId,
    productName: item.productName,
    variantId: item.variantId,
    variantLabel: item.variantLabel,
    color: item.color,
    colorHex: colorHexOf(item.color),
    displayName: variantDisplayName(item.productName, item.variantLabel, item.color),
    unitLabel: item.unitLabel,
    unitPrice: item.unitPrice,
    quantity: item.quantity,
    lineTotal: item.lineTotal,
    deliveryCharge: item.deliveryCharge,
    imageUrl: image ? mediaUrl(image.media) : null,
    productRoute: `/product/${item.productId}`,
  };
}

/** Order in lists (one supplier's part of a checkout). */
export interface OrderSummaryDTO {
  id: string;
  ref: string;
  groupId: string;
  status: OrderStatus;
  supplier: SupplierSummaryDTO;
  itemCount: number;
  items: OrderItemDTO[];
  subtotal: number;
  deliveryFee: number;
  /** Platform-funded discount allocated to this order. */
  discount: number;
  /** What the customer pays for this order. */
  total: number;
  estimatedDeliveryDate: string | null;
  paidAt: string | null;
  deliveredAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  route: string;
}

export function toOrderSummaryDTO(order: OrderSummaryRow): OrderSummaryDTO {
  return {
    id: order.id,
    ref: order.ref,
    groupId: order.groupId,
    status: order.status,
    supplier: toSupplierSummaryDTO(order.supplier),
    itemCount: order.items.length,
    items: order.items.map(toOrderItemDTO),
    subtotal: order.subtotal,
    deliveryFee: order.deliveryFee,
    discount: order.discount,
    total: order.total,
    estimatedDeliveryDate: order.estimatedDeliveryDate?.toISOString() ?? null,
    paidAt: order.paidAt?.toISOString() ?? null,
    deliveredAt: order.deliveredAt?.toISOString() ?? null,
    completedAt: order.completedAt?.toISOString() ?? null,
    cancelledAt: order.cancelledAt?.toISOString() ?? null,
    createdAt: order.createdAt.toISOString(),
    route: `/order/${order.id}`,
  };
}

/** Prisma include for checkout groups. */
export const orderGroupInclude = {
  orders: { include: orderSummaryInclude, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
} satisfies Prisma.OrderGroupInclude;

/** A group loaded with {@link orderGroupInclude}. */
export type OrderGroupRow = Prisma.OrderGroupGetPayload<{ include: typeof orderGroupInclude }>;

/** One checkout (one payment) with its per-supplier orders. */
export interface OrderGroupDTO {
  id: string;
  ref: string;
  status: OrderGroupStatus;
  subtotal: number;
  deliveryTotal: number;
  discountTotal: number;
  total: number;
  notes: string | null;
  paidAt: string | null;
  /** Unpaid checkouts expire at this time (stock is released). */
  expiresAt: string | null;
  createdAt: string;
  address: AddressSnapshotDTO;
  orders: OrderSummaryDTO[];
  /** How to pay: open /pay?purpose=ORDER&referenceId=<id> while canPay. */
  payment: { purpose: 'ORDER'; referenceId: string; amount: number; canPay: boolean; expiresAt: string | null };
}

export function toOrderGroupDTO(group: OrderGroupRow, now: Date = new Date()): OrderGroupDTO {
  const canPay = group.status === 'AWAITING_PAYMENT' && (group.expiresAt === null || group.expiresAt.getTime() > now.getTime());
  return {
    id: group.id,
    ref: group.ref,
    status: group.status,
    subtotal: group.subtotal,
    deliveryTotal: group.deliveryTotal,
    discountTotal: group.discountTotal,
    total: group.total,
    notes: group.notes,
    paidAt: group.paidAt?.toISOString() ?? null,
    expiresAt: group.expiresAt?.toISOString() ?? null,
    createdAt: group.createdAt.toISOString(),
    address: readAddressSnapshot(group.addressSnapshot, group.cityId),
    orders: group.orders.map(toOrderSummaryDTO),
    payment: { purpose: 'ORDER', referenceId: group.id, amount: group.total, canPay, expiresAt: group.expiresAt?.toISOString() ?? null },
  };
}

/** Who made a status change. */
export type TimelineActor = 'CUSTOMER' | 'SUPPLIER' | 'ADMIN' | 'SYSTEM';

/** One status change. */
export interface TimelineEventDTO {
  id: string;
  fromStatus: OrderStatus | null;
  status: OrderStatus;
  note: string | null;
  actor: TimelineActor;
  at: string;
}

export function toTimeline(
  events: ReadonlyArray<{ id: string; fromStatus: OrderStatus | null; toStatus: OrderStatus; note: string | null; actorUserId: string | null; createdAt: Date }>,
  parties: { customerId: string; supplierUserId: string },
): TimelineEventDTO[] {
  return events.map((event) => ({
    id: event.id,
    fromStatus: event.fromStatus,
    status: event.toStatus,
    note: event.note,
    actor:
      event.actorUserId === null
        ? 'SYSTEM'
        : event.actorUserId === parties.customerId
          ? 'CUSTOMER'
          : event.actorUserId === parties.supplierUserId
            ? 'SUPPLIER'
            : 'ADMIN',
    at: event.createdAt.toISOString(),
  }));
}

/** Payment summary for an order. */
export interface OrderPaymentDTO {
  id: string;
  ref: string;
  status: PaymentStatus;
  method: PaymentMethod;
  amount: number;
  paidAt: string | null;
  /** Development payment simulator ("TEST MODE"). */
  isSimulated: boolean;
}

/** Refund state of an order. */
export interface OrderRefundDTO {
  /** PENDING = waiting for Poday Wala to process the refund (no provider refund yet). */
  status: RefundStatus | 'PENDING';
  amount: number;
  requestedAt: string | null;
  refundId: string | null;
}

/** Commission split of an order (supplier view). */
export interface OrderEarningsDTO {
  /** Items + delivery (before any platform-funded discount). */
  gross: number;
  commissionRateBps: number;
  commission: number;
  net: number;
  status: CommissionStatus | null;
}

/** Computes the commission split stored at checkout. */
export function earningsOf(order: { subtotal: number; deliveryFee: number; commissionRateBps: number; commissionAmount: number | null }, status: CommissionStatus | null): OrderEarningsDTO {
  const gross = order.subtotal + order.deliveryFee;
  const commission = order.commissionAmount ?? applyBps(gross, order.commissionRateBps);
  return { gross, commissionRateBps: order.commissionRateBps, commission, net: gross - commission, status };
}
