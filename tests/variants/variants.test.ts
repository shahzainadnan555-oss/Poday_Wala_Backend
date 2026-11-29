/**
 * Product size options (ProductVariant) - staff management through /api/v1/admin/store/products (house store),
 * catalogue "from" prices, cart, checkout, order snapshots, stock per size and invoices.
 */
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma, type User } from '../../src/lib/db';
import { createInvoiceForPayment } from '../../src/modules/finance/invoices';
import { authHeaders, buildTestApp, createHouse, createProduct, createSupplier, createUser, getCategory, getSubcategory, getUnit, resetDb } from '../helpers';
import { createStaff } from '../admin/helpers';
import { addToCart, checkout, createAddress, createMediaRow, payGroup } from '../orders/helpers';

const SNAKE_SIZES = [
  { label: 'Small', description: '8 inch pot, about 1 ft tall', price: 900 },
  { label: 'Medium', description: '10-12 inch pot', price: 1500, compareAtPrice: 1800 },
  { label: 'Large', description: '14 inch pot, about 3 ft tall', price: 2800 },
];

describe('product sizes (variants)', () => {
  let app: FastifyInstance;
  let customer: User;
  let house: Awaited<ReturnType<typeof createHouse>>;
  let staff: User;
  let staffHeaders: Record<string, string>;
  let photographer: User;

  const STORE = '/api/v1/admin/store/products';

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
    house = await createHouse();
    customer = await createUser({ phoneVerified: true });
    staff = await createStaff(['CATALOG']);
    staffHeaders = await authHeaders(staff);
    // Photos are uploaded by a DIFFERENT catalog staff member.
    photographer = await createStaff(['CATALOG']);
  });

  /** Creates and publishes "Snake Plant" in three sizes through the admin store API. */
  async function createSizedProduct(options: { trackInventory?: boolean; sizes?: Array<Record<string, unknown>> } = {}) {
    const headers = staffHeaders;
    const category = await getCategory('plants-soft-landscaping');
    const subcategory = await getSubcategory('plants-soft-landscaping', 'indoor-plants');
    const unit = await getUnit('PER_PLANT');
    const image = await createMediaRow(photographer.id, 'PRODUCT_IMAGE');
    const created = await app.inject({
      method: 'POST',
      url: STORE,
      headers,
      payload: {
        name: 'Snake Plant',
        description: 'Hardy indoor plant.',
        categoryId: category.id,
        subcategoryId: subcategory.id,
        unitId: unit.id,
        trackInventory: options.trackInventory ?? false,
        images: [{ mediaId: image.id }],
        variants: options.sizes ?? SNAKE_SIZES,
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const product = created.json();
    const live = await app.inject({ method: 'POST', url: `${STORE}/${product.id}/status`, headers, payload: { status: 'ACTIVE' } });
    expect(live.statusCode, live.body).toBe(200);
    return { headers, product: live.json() as { id: string; price: number; variants: Array<{ id: string; label: string; price: number; stockQuantity: number; active: boolean }> } };
  }

  function variantId(product: { variants: Array<{ id: string; label: string }> }, label: string): string {
    const found = product.variants.find((variant) => variant.label === label);
    if (!found) throw new Error(`No size ${label}`);
    return found.id;
  }

  async function addItem(user: User, payload: Record<string, unknown>) {
    return app.inject({ method: 'POST', url: '/api/v1/cart/items', headers: await authHeaders(user), payload });
  }

  it('staff create sizes: product price = lowest size price, sizes listed with "from" price in the catalogue and detail', async () => {
    const { product } = await createSizedProduct();
    expect(product).toMatchObject({ price: 900, hasVariants: true });
    expect(product.variants.map((variant) => [variant.label, variant.price, variant.active])).toEqual([
      ['Small', 900, true],
      ['Medium', 1500, true],
      ['Large', 2800, true],
    ]);

    const list = await app.inject({ method: 'GET', url: '/api/v1/catalog/products?q=snake' });
    expect(list.statusCode, list.body).toBe(200);
    const card = list.json().items.find((item: { id: string }) => item.id === product.id);
    expect(card).toMatchObject({ price: 900, hasVariants: true, priceIsFrom: true });
    expect(card.variants).toMatchObject([
      { label: 'Small', description: '8 inch pot, about 1 ft tall', price: 900, compareAtPrice: null, inStock: true, isDefault: true },
      { label: 'Medium', price: 1500, compareAtPrice: 1800, discountPercent: 17, inStock: true, isDefault: false },
      { label: 'Large', price: 2800, inStock: true },
    ]);

    // Price filters / sorting work on the "from" price.
    const cheap = await app.inject({ method: 'GET', url: '/api/v1/catalog/products?q=snake&maxPrice=1000' });
    expect(cheap.json().items.map((item: { id: string }) => item.id)).toContain(product.id);

    const detail = await app.inject({ method: 'GET', url: `/api/v1/products/${product.id}` });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json()).toMatchObject({ price: 900, hasVariants: true, priceIsFrom: true, cartLines: [], inCart: null });
    expect(detail.json().variants).toHaveLength(3);
    expect(detail.json().variants[0]).toMatchObject({ label: 'Small', maxPurchasable: null });
  });

  it('requires a size of THIS product in the cart and charges the chosen size price', async () => {
    const { product } = await createSizedProduct();
    const other = await createSizedProduct();

    const missing = await addItem(customer, { productId: product.id, quantity: 1 });
    expect(missing.statusCode, missing.body).toBe(400);
    expect(missing.json().error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Please choose a size (Small, Medium or Large).', details: { reason: 'VARIANT_REQUIRED' } });

    const foreign = await addItem(customer, { productId: product.id, variantId: variantId(other.product, 'Medium'), quantity: 1 });
    expect(foreign.statusCode, foreign.body).toBe(400);
    expect(foreign.json().error.message).toBe("This size doesn't belong to this product. Please choose one of its sizes.");

    const medium = await addItem(customer, { productId: product.id, variantId: variantId(product, 'Medium'), quantity: 2 });
    expect(medium.statusCode, medium.body).toBe(200);
    await addItem(customer, { productId: product.id, variantId: variantId(product, 'Medium'), quantity: 1 }); // merges
    await addItem(customer, { productId: product.id, variantId: variantId(product, 'Large'), quantity: 1 }); // separate line
    const cart = (await app.inject({ method: 'GET', url: '/api/v1/cart', headers: await authHeaders(customer) })).json();
    const lines = cart.groups[0].items as Array<{ variant: { label: string }; displayName: string; quantity: number; unitPrice: number; lineTotal: number }>;
    expect(lines.map((line) => [line.displayName, line.variant.label, line.quantity, line.unitPrice, line.lineTotal])).toEqual([
      ['Snake Plant · Medium', 'Medium', 3, 1500, 4500],
      ['Snake Plant · Large', 'Large', 1, 2800, 2800],
    ]);
    expect(cart.totals.subtotal).toBe(7300);

    const detail = await app.inject({ method: 'GET', url: `/api/v1/products/${product.id}`, headers: await authHeaders(customer) });
    expect(detail.json().cartLines).toHaveLength(2);
    expect(detail.json().cartLines[0]).toMatchObject({ variantId: variantId(product, 'Medium'), quantity: 3 });

    // Checkout + payable use the size prices server-side (500 delivery for the house store area).
    const address = await createAddress(customer.id);
    const result = await checkout(app, customer, address.id, { expectedTotal: 7800 });
    expect(result.orderGroup).toMatchObject({ subtotal: 7300, deliveryTotal: 500, total: 7800 });
    expect(result.payment.amount).toBe(7800);
    const items = await prisma.orderItem.findMany({ where: { order: { groupId: result.orderGroup.id } }, orderBy: { unitPrice: 'asc' } });
    expect(items.map((item) => [item.productName, item.variantLabel, item.unitPrice, item.quantity, item.lineTotal])).toEqual([
      ['Snake Plant', 'Medium', 1500, 3, 4500],
      ['Snake Plant', 'Large', 2800, 1, 2800],
    ]);
  });

  it('order items keep the size name and price after staff change or remove sizes; the invoice shows the size', async () => {
    const { product, headers } = await createSizedProduct();
    expect((await addItem(customer, { productId: product.id, variantId: variantId(product, 'Medium'), quantity: 2 })).statusCode).toBe(200);
    const address = await createAddress(customer.id);
    const result = await checkout(app, customer, address.id);
    const orderId = result.orderGroup.orders[0]?.id as string;

    // Staff rename Medium, change its price and drop Large.
    const updated = await app.inject({
      method: 'PATCH',
      url: `${STORE}/${product.id}`,
      headers,
      payload: {
        variants: [
          { id: variantId(product, 'Small'), label: 'Small', description: '8 inch pot', price: 950 },
          { id: variantId(product, 'Medium'), label: 'Medium (12 inch)', description: '12 inch pot', price: 1700 },
        ],
      },
    });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json()).toMatchObject({ price: 950, hasVariants: true });
    expect(updated.json().variants.map((variant: { label: string; active: boolean; price: number }) => [variant.label, variant.active, variant.price])).toEqual([
      ['Small', true, 950],
      ['Medium (12 inch)', true, 1700],
      ['Large', false, 2800],
    ]);
    const priceAudit = await prisma.auditLog.findFirst({ where: { entityId: product.id, action: 'admin.store.product.price.update' } });
    expect(priceAudit?.after).toMatchObject({ price: 950 });

    const order = await app.inject({ method: 'GET', url: `/api/v1/orders/${orderId}`, headers: await authHeaders(customer) });
    expect(order.statusCode, order.body).toBe(200);
    expect(order.json().items[0]).toMatchObject({ productName: 'Snake Plant', variantLabel: 'Medium', displayName: 'Snake Plant · Medium', unitPrice: 1500, quantity: 2, lineTotal: 3000 });
    // The payable amount is still the checkout snapshot (server truth).
    const payment = await payGroup(result.orderGroup.id, customer.id, result.orderGroup.total);

    const invoice = await prisma.$transaction((tx) => createInvoiceForPayment(tx, payment));
    expect(invoice).toMatchObject({ subtotal: 3500, discount: 0, total: 3500 });
    expect(invoice.lineItems).toEqual([
      { description: 'Snake Plant · Medium', quantity: 2, unitPrice: 1500, total: 3000 },
      { description: expect.stringMatching(/^Delivery/), quantity: 1, unitPrice: 500, total: 500 },
    ]);

    // A cart line of a removed size can no longer be ordered.
    const again = await createSizedProduct();
    expect((await addItem(customer, { productId: again.product.id, variantId: variantId(again.product, 'Large'), quantity: 1 })).statusCode).toBe(200);
    await app.inject({
      method: 'PATCH',
      url: `${STORE}/${again.product.id}`,
      headers: again.headers,
      payload: { variants: SNAKE_SIZES.filter((size) => size.label !== 'Large') },
    });
    const cart = (await app.inject({ method: 'GET', url: '/api/v1/cart', headers: await authHeaders(customer) })).json();
    expect(cart.groups[0].items[0]).toMatchObject({ state: 'UNAVAILABLE', included: false, message: 'This size is no longer available. Remove it and choose another size.' });
    const inactive = await addItem(customer, { productId: again.product.id, variantId: variantId(again.product, 'Large'), quantity: 1 });
    expect(inactive.statusCode).toBe(400);
    expect(inactive.json().error.message).toBe('This size is no longer available. Please choose another size.');
  });

  it('tracks stock per size when the product tracks inventory (and has no limit when it does not)', async () => {
    const { product, headers } = await createSizedProduct({
      trackInventory: true,
      sizes: [
        { label: 'Small', price: 900, stockQuantity: 5 },
        { label: 'Large', price: 2800, stockQuantity: 1 },
      ],
    });
    const small = variantId(product, 'Small');
    const large = variantId(product, 'Large');
    expect(await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).toMatchObject({ stockQuantity: 6, price: 900 });
    expect(await prisma.inventoryMovement.count({ where: { productId: product.id, reason: 'RESTOCK' } })).toBe(2);

    const tooMany = await addItem(customer, { productId: product.id, variantId: large, quantity: 2 });
    expect(tooMany.statusCode, tooMany.body).toBe(409);
    expect(tooMany.json().error.message).toBe('Only 1 plant can be ordered right now.');
    expect((await addItem(customer, { productId: product.id, variantId: small, quantity: 4 })).statusCode).toBe(200);
    expect((await addItem(customer, { productId: product.id, variantId: large, quantity: 1 })).statusCode).toBe(200);

    const address = await createAddress(customer.id);
    const result = await checkout(app, customer, address.id);
    expect(result.orderGroup.subtotal).toBe(4 * 900 + 2800);
    const after = await prisma.productVariant.findMany({ where: { productId: product.id }, orderBy: { sortOrder: 'asc' } });
    expect(after.map((variant) => variant.stockQuantity)).toEqual([1, 0]);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity).toBe(1);
    const reserved = await prisma.inventoryMovement.findMany({ where: { productId: product.id, reason: 'ORDER_RESERVED' } });
    expect(reserved.map((movement) => movement.variantId).sort()).toEqual([small, large].sort());

    // Large is now sold out for everyone else; the detail says so per size.
    const detail = (await app.inject({ method: 'GET', url: `/api/v1/products/${product.id}` })).json();
    expect(detail.variants.map((variant: { label: string; inStock: boolean }) => [variant.label, variant.inStock])).toEqual([
      ['Small', true],
      ['Large', false],
    ]);

    // Cancelling the unpaid checkout gives each size its stock back.
    const cancel = await app.inject({ method: 'POST', url: `/api/v1/orders/${result.orderGroup.orders[0]?.id}/cancel`, headers: await authHeaders(customer), payload: { reason: 'Changed my mind' } });
    expect(cancel.statusCode, cancel.body).toBe(200);
    const restored = await prisma.productVariant.findMany({ where: { productId: product.id }, orderBy: { sortOrder: 'asc' } });
    expect(restored.map((variant) => variant.stockQuantity)).toEqual([5, 1]);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).stockQuantity).toBe(6);

    // Staff stock changes need the size.
    const noSize = await app.inject({ method: 'POST', url: `${STORE}/${product.id}/stock`, headers, payload: { set: 10, note: 'New delivery' } });
    expect(noSize.statusCode).toBe(400);
    expect(noSize.json().error.details.fields.variantId).toBeDefined();
    const restock = await app.inject({ method: 'POST', url: `${STORE}/${product.id}/stock`, headers, payload: { delta: 4, variantId: large, note: 'New delivery' } });
    expect(restock.statusCode, restock.body).toBe(200);
    expect(restock.json().movement).toMatchObject({ variantId: large, delta: 4, balanceAfter: 5 });
    expect(restock.json().product).toMatchObject({ stockQuantity: 10 });
    expect((await prisma.productVariant.findUniqueOrThrow({ where: { id: large } })).stockQuantity).toBe(5);
    const history = await app.inject({ method: 'GET', url: `${STORE}/${product.id}/inventory`, headers });
    expect(history.json().items[0]).toMatchObject({ variantId: large, delta: 4, reason: 'RESTOCK' });

    // Untracked: no stock limit at all.
    const untracked = await createSizedProduct({ trackInventory: false });
    expect((await addItem(customer, { productId: untracked.product.id, variantId: variantId(untracked.product, 'Large'), quantity: 250 })).statusCode).toBe(200);
  });

  it('products without sizes work exactly as before and reject a variantId', async () => {
    const plain = await createProduct({ unitCode: 'PER_PLANT', price: 350, stockQuantity: 10, name: 'Areca palm' });
    const sized = await createSizedProduct();
    const foreign = await addItem(customer, { productId: plain.id, variantId: variantId(sized.product, 'Small'), quantity: 1 });
    expect(foreign.statusCode).toBe(400);
    expect(foreign.json().error.message).toBe('This product does not come in sizes.');

    const added = await addItem(customer, { productId: plain.id, quantity: 2 });
    expect(added.statusCode, added.body).toBe(200);
    expect(added.json().groups[0].items[0]).toMatchObject({ variantId: null, variant: null, displayName: 'Areca palm', unitPrice: 350, lineTotal: 700 });
    await addItem(customer, { productId: plain.id, quantity: 1 });
    const cart = (await app.inject({ method: 'GET', url: '/api/v1/cart', headers: await authHeaders(customer) })).json();
    expect(cart.groups[0].items).toHaveLength(1);
    expect(cart.groups[0].items[0].quantity).toBe(3);

    const card = (await app.inject({ method: 'GET', url: '/api/v1/catalog/products?q=areca' })).json().items[0];
    expect(card).toMatchObject({ id: plain.id, price: 350, hasVariants: false, priceIsFrom: false, variants: [] });

    const address = await createAddress(customer.id);
    const result = await checkout(app, customer, address.id);
    const item = await prisma.orderItem.findFirstOrThrow({ where: { order: { groupId: result.orderGroup.id } } });
    expect(item).toMatchObject({ productName: 'Areca palm', unitPrice: 350, quantity: 3, variantId: null, variantLabel: null });
  });

  it('a product that gains sizes asks for a size for older cart lines', async () => {
    const product = await createProduct({ supplierId: house.storeId, unitCode: 'PER_PLANT', price: 1200, name: 'Ficus', trackInventory: false });
    await addToCart(app, customer, product.id, 1);
    const media = await createMediaRow(photographer.id, 'PRODUCT_IMAGE');
    await prisma.productImage.create({ data: { productId: product.id, mediaId: media.id } });
    const patched = await app.inject({
      method: 'PATCH',
      url: `${STORE}/${product.id}`,
      headers: staffHeaders,
      payload: { price: 5000, variants: [{ label: 'Small', price: 1100 }, { label: 'Large', price: 2100, isDefault: true }] },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(patched.json()).toMatchObject({ price: 1100 });
    expect(patched.json().variants.find((variant: { isDefault: boolean }) => variant.isDefault)?.label).toBe('Large');
    const cart = (await app.inject({ method: 'GET', url: '/api/v1/cart', headers: await authHeaders(customer) })).json();
    expect(cart.groups[0].items[0]).toMatchObject({ state: 'UNAVAILABLE', included: false });
    expect(cart.canCheckout).toBe(false);

    // [] stops selling in sizes: every size is deactivated, the product is plain again.
    const plain = await app.inject({ method: 'PATCH', url: `${STORE}/${product.id}`, headers: staffHeaders, payload: { variants: [], price: 1250 } });
    expect(plain.statusCode, plain.body).toBe(200);
    expect(plain.json()).toMatchObject({ hasVariants: false, price: 1250 });
    const ok = (await app.inject({ method: 'GET', url: '/api/v1/cart', headers: await authHeaders(customer) })).json();
    expect(ok.groups[0].items[0]).toMatchObject({ state: 'OK', unitPrice: 1250 });
  });

  it('validates size lists and only lets CATALOG staff edit sizes of house products', async () => {
    const { product, headers } = await createSizedProduct();
    const duplicate = await app.inject({
      method: 'PATCH',
      url: `${STORE}/${product.id}`,
      headers,
      payload: { variants: [{ label: 'Small', price: 900 }, { label: 'small', price: 950 }] },
    });
    expect(duplicate.statusCode).toBe(400);
    expect(duplicate.json().error.message).toBe('"small" is listed twice. Give every size a different name.');
    const compare = await app.inject({ method: 'PATCH', url: `${STORE}/${product.id}`, headers, payload: { variants: [{ label: 'Small', price: 900, compareAtPrice: 800 }] } });
    expect(compare.statusCode).toBe(400);
    const missingPrice = await app.inject({ method: 'PATCH', url: `${STORE}/${product.id}`, headers, payload: { variants: [{ label: 'Small' }] } });
    expect(missingPrice.statusCode).toBe(400);

    const someoneElse = await createSizedProduct();
    const foreignId = await app.inject({
      method: 'PATCH',
      url: `${STORE}/${product.id}`,
      headers,
      payload: { variants: [{ id: variantId(someoneElse.product, 'Small'), label: 'Small', price: 1 }] },
    });
    expect(foreignId.statusCode).toBe(400);
    expect(foreignId.json().error.message).toBe('One of these sizes does not belong to this product.');

    // Staff without CATALOG and customers get 403; a product of another store is not reachable (404).
    const ordersStaff = await createStaff(['ORDERS']);
    const other = await app.inject({ method: 'PATCH', url: `${STORE}/${product.id}`, headers: await authHeaders(ordersStaff), payload: { variants: [{ label: 'Small', price: 1 }] } });
    expect(other.statusCode).toBe(403);
    const asCustomer = await app.inject({ method: 'PATCH', url: `${STORE}/${product.id}`, headers: await authHeaders(customer), payload: { variants: [{ label: 'Small', price: 1 }] } });
    expect(asCustomer.statusCode).toBe(403);
    const { supplier: foreignStore } = await createSupplier();
    const foreign = await createProduct({ supplierId: foreignStore.id });
    const foreignStock = await app.inject({ method: 'POST', url: `${STORE}/${foreign.id}/stock`, headers, payload: { set: 1 } });
    expect(foreignStock.statusCode).toBe(404);
    const untouched = await prisma.productVariant.findMany({ where: { productId: product.id }, orderBy: { sortOrder: 'asc' } });
    expect(untouched.map((variant) => [variant.label, variant.price])).toEqual([
      ['Small', 900],
      ['Medium', 1500],
      ['Large', 2800],
    ]);

    // The admin catalog product view shows the sizes.
    const moderation = await app.inject({ method: 'GET', url: `/api/v1/admin/catalog/products/${product.id}`, headers });
    expect(moderation.statusCode, moderation.body).toBe(200);
    expect(moderation.json()).toMatchObject({ hasVariants: true, variants: [{ label: 'Small', price: 900 }, { label: 'Medium' }, { label: 'Large' }] });
  });
});
