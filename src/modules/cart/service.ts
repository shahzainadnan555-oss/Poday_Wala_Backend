/**
 * Cart service - OWNER: COMMERCE. A server-backed cart (one per user, one line per product + size + colour).
 *
 * Mutations lock the user's Cart row (SELECT … FOR UPDATE) so concurrent taps cannot lose updates, and
 * validate the resulting quantity against the live product (min / step / max / decimals / stock).
 * Every endpoint returns the freshly evaluated cart (see ./engine.ts).
 */
import { prisma, type Tx } from '../../lib/db';
import { AppError, badRequest, notFound } from '../../lib/errors';
import type { DeliveryLocation } from '../suppliers/delivery';
import { checkQuantity, hasAtMostDecimals, productAvailability, quantityRulesOf, QUOTE_ONLY_MESSAGE, roundQty } from '../suppliers/rules';
import { parseColorOptions, resolveColorChoice } from '../suppliers/colors';
import { activeVariantsArgs, variantStockSource } from '../suppliers/variants';
import { evaluateCart, toCartDTO, type CartDTO, type DeliverToDTO } from './engine';

/** Maximum distinct products in a cart. */
export const MAX_CART_LINES = 50;

/** Location query accepted by the cart endpoints. */
export interface CartLocationQuery {
  addressId?: string;
  cityId?: string;
  areaId?: string;
}

/**
 * Resolves where to quote delivery: ?addressId (must be the user's) > ?cityId (+ ?areaId) > the user's
 * default address > the user's profile city > none.
 */
export async function resolveCartLocation(userId: string, query: CartLocationQuery): Promise<{ location: DeliveryLocation | null; deliverTo: DeliverToDTO | null }> {
  const addressSelect = {
    id: true,
    label: true,
    cityId: true,
    areaId: true,
    city: { select: { name: true } },
    area: { select: { name: true } },
  } as const;
  if (query.addressId) {
    const address = await prisma.address.findFirst({ where: { id: query.addressId, userId }, select: addressSelect });
    if (!address) throw notFound('Address not found.');
    const location = { cityId: address.cityId, cityName: address.city.name, areaId: address.areaId, areaName: address.area?.name ?? null };
    return { location, deliverTo: { source: 'ADDRESS', addressId: address.id, label: address.label, ...location } };
  }
  if (query.cityId) {
    const city = await prisma.city.findUnique({ where: { id: query.cityId }, select: { id: true, name: true } });
    if (!city) throw badRequest('Choose a city from the list.', { fields: { cityId: 'Unknown city.' } });
    let area: { id: string; name: string } | null = null;
    if (query.areaId) {
      area = await prisma.area.findFirst({ where: { id: query.areaId, cityId: city.id }, select: { id: true, name: true } });
      if (!area) throw badRequest('Choose an area of the selected city.', { fields: { areaId: 'Unknown area.' } });
    }
    const location = { cityId: city.id, cityName: city.name, areaId: area?.id ?? null, areaName: area?.name ?? null };
    return { location, deliverTo: { source: 'CITY', addressId: null, label: null, ...location } };
  }
  const address = await prisma.address.findFirst({ where: { userId }, orderBy: [{ isDefault: 'desc' }, { updatedAt: 'desc' }], select: addressSelect });
  if (address) {
    const location = { cityId: address.cityId, cityName: address.city.name, areaId: address.areaId, areaName: address.area?.name ?? null };
    return { location, deliverTo: { source: 'DEFAULT_ADDRESS', addressId: address.id, label: address.label, ...location } };
  }
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { city: { select: { id: true, name: true } } } });
  if (user?.city) {
    const location = { cityId: user.city.id, cityName: user.city.name, areaId: null, areaName: null };
    return { location, deliverTo: { source: 'PROFILE_CITY', addressId: null, label: null, ...location } };
  }
  return { location: null, deliverTo: null };
}

/** GET /cart */
export async function getCart(userId: string, query: CartLocationQuery): Promise<CartDTO> {
  const { location, deliverTo } = await resolveCartLocation(userId, query);
  return toCartDTO(await evaluateCart(prisma, userId, location), deliverTo);
}

/** Locks (creating if needed) the user's cart row for the rest of the transaction. */
export async function lockCart(tx: Tx, userId: string): Promise<string> {
  await tx.cart.upsert({ where: { userId }, create: { userId }, update: {} });
  const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "Cart" WHERE "userId" = ${userId}::uuid FOR UPDATE`;
  const id = rows[0]?.id;
  if (!id) throw new Error('Cart row vanished while locking');
  return id;
}

async function loadBuyableProduct(tx: Tx, productId: string, userId: string) {
  const product = await tx.product.findUnique({
    where: { id: productId },
    include: {
      unit: true,
      category: { select: { active: true } },
      supplier: { select: { userId: true, verificationStatus: true, user: { select: { status: true } } } },
      variants: activeVariantsArgs,
    },
  });
  if (!product) throw notFound('This product is not available.');
  if (product.quoteOnly) {
    throw new AppError('PRODUCT_QUOTE_ONLY', QUOTE_ONLY_MESSAGE, { statusCode: 409, details: { reason: 'QUOTE_ONLY', productId: product.id } });
  }
  if (product.supplier.userId === userId) {
    throw new AppError('OWN_PRODUCT', "You can't order products from your own store.", { statusCode: 403 });
  }
  return product;
}

/** Rejects quantities with more than 3 decimals instead of silently rounding them. */
function assertPrecision(quantity: number): void {
  if (!hasAtMostDecimals(quantity)) {
    const message = 'Use at most 3 decimal places.';
    throw badRequest(message, { fields: { quantity: message }, reason: 'DECIMALS' });
  }
}

type BuyableProduct = Awaited<ReturnType<typeof loadBuyableProduct>>;
type BuyableVariant = BuyableProduct['variants'][number];

/**
 * Resolves the size of a cart line: required when the product has active sizes, and it must be one of
 * THIS product's active sizes (400 otherwise); must be absent for products without sizes.
 */
async function resolveVariant(tx: Tx, product: BuyableProduct, variantId: string | null | undefined): Promise<BuyableVariant | null> {
  if (product.variants.length === 0) {
    if (!variantId) return null;
    const known = await tx.productVariant.findFirst({ where: { id: variantId, productId: product.id }, select: { id: true } });
    const message = known ? 'This size is no longer available.' : 'This product does not come in sizes.';
    throw badRequest(message, { fields: { variantId: message }, reason: known ? 'VARIANT_INACTIVE' : 'NO_VARIANTS' });
  }
  if (!variantId) {
    const labels = product.variants.map((variant) => variant.label);
    const list = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} or ${labels[labels.length - 1]}` : (labels[0] ?? '');
    const message = `Please choose a size (${list}).`;
    throw badRequest(message, { fields: { variantId: message }, reason: 'VARIANT_REQUIRED' });
  }
  const variant = product.variants.find((candidate) => candidate.id === variantId);
  if (!variant) {
    const inactive = await tx.productVariant.findFirst({ where: { id: variantId, productId: product.id }, select: { id: true } });
    const message = inactive ? 'This size is no longer available. Please choose another size.' : "This size doesn't belong to this product. Please choose one of its sizes.";
    throw badRequest(message, { fields: { variantId: message }, reason: inactive ? 'VARIANT_INACTIVE' : 'VARIANT_MISMATCH' });
  }
  return variant;
}

function assertQuantity(product: BuyableProduct, variant: BuyableVariant | null, quantity: number): void {
  const source = variantStockSource(product, variant);
  const availability = productAvailability(source);
  if (!availability.purchasable) {
    const message = variant && availability.code === 'OUT_OF_STOCK' ? `Size ${variant.label} is out of stock right now.` : availability.message;
    throw new AppError('PRODUCT_UNAVAILABLE', message, { statusCode: 409, details: { reason: availability.code } });
  }
  const rules = quantityRulesOf(product, product.unit);
  const problem = checkQuantity(quantity, rules, source);
  if (!problem) return;
  if (problem.code === 'STOCK') {
    throw new AppError('OUT_OF_STOCK', problem.message, { statusCode: 409, details: { fields: { quantity: problem.message }, reason: problem.code } });
  }
  throw badRequest(problem.message, { fields: { quantity: problem.message }, reason: problem.code });
}

/** The colour of a cart line: required for products sold in colours (canonical palette name), else null. */
function resolveColor(product: BuyableProduct, color: string | null | undefined): string | null {
  return resolveColorChoice(parseColorOptions(product.colorOptions), color)?.name ?? null;
}

/**
 * POST /cart/items - adds to the existing quantity when the same product (and size and colour) is already in
 * the cart. `variantId` is required for products sold in sizes, `color` for products sold in colours; the
 * price is always the chosen size's price (the colour never changes it).
 */
export async function addCartItem(
  userId: string,
  input: { productId: string; variantId?: string | null; color?: string | null; quantity: number },
  query: CartLocationQuery,
): Promise<CartDTO> {
  assertPrecision(input.quantity);
  await prisma.$transaction(async (tx) => {
    const cartId = await lockCart(tx, userId);
    const product = await loadBuyableProduct(tx, input.productId, userId);
    const variant = await resolveVariant(tx, product, input.variantId);
    const color = resolveColor(product, input.color);
    // One line per product + size + colour; the cart row lock above serialises concurrent adds.
    const existing = await tx.cartItem.findFirst({ where: { cartId, productId: product.id, variantId: variant?.id ?? null, color }, orderBy: { createdAt: 'asc' } });
    if (!existing && (await tx.cartItem.count({ where: { cartId } })) >= MAX_CART_LINES) {
      throw new AppError('CART_FULL', `Your cart can hold up to ${MAX_CART_LINES} different products. Check out or remove some first.`, { statusCode: 409 });
    }
    const quantity = roundQty((existing?.quantity ?? 0) + input.quantity);
    assertQuantity(product, variant, quantity);
    if (existing) await tx.cartItem.update({ where: { id: existing.id }, data: { quantity } });
    else await tx.cartItem.create({ data: { cartId, productId: product.id, variantId: variant?.id ?? null, color, quantity } });
    await tx.cart.update({ where: { id: cartId }, data: { updatedAt: new Date() } });
  });
  return getCart(userId, query);
}

async function ownItem(tx: Tx, userId: string, itemId: string) {
  const item = await tx.cartItem.findFirst({ where: { id: itemId, cart: { userId } } });
  if (!item) throw notFound('This item is no longer in your cart.');
  return item;
}

/**
 * PATCH /cart/items/:id - sets the quantity and/or changes the colour of a line. Changing to a colour that is
 * already in the cart (same product + size) merges the two lines.
 */
export async function updateCartItem(
  userId: string,
  itemId: string,
  input: { quantity?: number; color?: string | null },
  query: CartLocationQuery,
): Promise<CartDTO> {
  if (input.quantity !== undefined) assertPrecision(input.quantity);
  await prisma.$transaction(async (tx) => {
    const cartId = await lockCart(tx, userId);
    const item = await ownItem(tx, userId, itemId);
    const product = await loadBuyableProduct(tx, item.productId, userId);
    const variant = await resolveVariant(tx, product, item.variantId);
    const color = input.color !== undefined ? resolveColor(product, input.color) : item.color;
    const quantity = roundQty(input.quantity ?? item.quantity);
    const twin =
      color !== item.color
        ? await tx.cartItem.findFirst({ where: { cartId, productId: item.productId, variantId: item.variantId, color, id: { not: item.id } }, orderBy: { createdAt: 'asc' } })
        : null;
    if (twin) {
      const merged = roundQty(twin.quantity + quantity);
      assertQuantity(product, variant, merged);
      await tx.cartItem.update({ where: { id: twin.id }, data: { quantity: merged } });
      await tx.cartItem.delete({ where: { id: item.id } });
    } else {
      assertQuantity(product, variant, quantity);
      await tx.cartItem.update({ where: { id: item.id }, data: { quantity, color } });
    }
    await tx.cart.update({ where: { id: cartId }, data: { updatedAt: new Date() } });
  });
  return getCart(userId, query);
}

/** DELETE /cart/items/:id */
export async function removeCartItem(userId: string, itemId: string, query: CartLocationQuery): Promise<CartDTO> {
  await prisma.$transaction(async (tx) => {
    const cartId = await lockCart(tx, userId);
    const item = await ownItem(tx, userId, itemId);
    await tx.cartItem.delete({ where: { id: item.id } });
    await tx.cart.update({ where: { id: cartId }, data: { updatedAt: new Date() } });
  });
  return getCart(userId, query);
}

/** DELETE /cart - removes every line. */
export async function clearCart(userId: string, query: CartLocationQuery): Promise<CartDTO> {
  await prisma.$transaction(async (tx) => {
    const cartId = await lockCart(tx, userId);
    await tx.cartItem.deleteMany({ where: { cartId } });
    await tx.cart.update({ where: { id: cartId }, data: { updatedAt: new Date() } });
  });
  return getCart(userId, query);
}
