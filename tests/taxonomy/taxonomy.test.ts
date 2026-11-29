/**
 * Three-level plant catalogue (Category → section → sub-section) and product colours: descendant filtering
 * and counts, the idempotent taxonomy seed, the plant importer format, colour validation in the admin store API,
 * colour choice in the cart (required / invalid / none / uniqueness), and the order / invoice / notification
 * snapshot of the colour.
 */
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { applyPlantTaxonomy, PLANT_TAXONOMY, SUPERSEDED_PLANT_SECTIONS } from '../../prisma/seed-data/plant-taxonomy';
import { seedPlants } from '../../prisma/seed-plants';
import { prisma, type User } from '../../src/lib/db';
import { createInvoiceForPayment } from '../../src/modules/finance/invoices';
import { COLOR_PALETTE } from '../../src/modules/suppliers/colors';
import { authHeaders, buildTestApp, createHouse, createProduct, createSupplier, createUser, getCategory, getSubcategory, getUnit, resetDb } from '../helpers';
import { checkout, createAddress, createMediaRow, eventually, payGroup } from '../orders/helpers';

const PLANTS = 'plants-soft-landscaping';

type SubDTO = { id: string; slug: string; name: string; parentId: string | null; sortOrder: number; counts: { products: number; services: number }; children: SubDTO[] };

describe('plant taxonomy & colours', () => {
  let app: FastifyInstance;
  let customer: User;

  beforeAll(async () => {
    app = await buildTestApp();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb();
    customer = await createUser({ phoneVerified: true });
  });

  async function plantsCategory(): Promise<{ id: string; subcategories: SubDTO[]; counts: { products: number } }> {
    const response = await app.inject({ method: 'GET', url: `/api/v1/catalog/categories/${PLANTS}` });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().category;
  }
  async function listIds(query: string): Promise<string[]> {
    const response = await app.inject({ method: 'GET', url: `/api/v1/catalog/products?${query}` });
    expect(response.statusCode, response.body).toBe(200);
    return (response.json().items as Array<{ id: string }>).map((item) => item.id).sort();
  }

  // ---------------------------------------------------------------------------------------------
  // Tree, counts, filtering
  // ---------------------------------------------------------------------------------------------

  it('the embedded taxonomy is identical to docs/plant-taxonomy.json', async () => {
    const docs = JSON.parse(await readFile(join(process.cwd(), '..', 'docs', 'plant-taxonomy.json'), 'utf8'));
    expect(PLANT_TAXONOMY.category).toBe(docs.category);
    expect(PLANT_TAXONOMY.sections).toEqual(docs.sections);
    expect(PLANT_TAXONOMY.colors).toEqual(docs.colors);
    expect(COLOR_PALETTE.map((color) => color.name)).toEqual(docs.colors);
  });

  it('fresh installs get the tree: sections in file order first, children nested, legacy after, superseded hidden', async () => {
    const category = await plantsCategory();
    const slugs = category.subcategories.map((sub) => sub.slug);
    const sectionSlugs = PLANT_TAXONOMY.sections.map((section) => section.slug);
    expect(slugs.slice(0, sectionSlugs.length)).toEqual(sectionSlugs);
    // Legacy non-plant subcategories (soil, pots, services) stay, after the sections.
    expect(slugs).toEqual(expect.arrayContaining(['soil', 'plant-pots', 'plant-installation', 'lawn-grass']));
    expect(slugs.indexOf('soil')).toBeGreaterThan(sectionSlugs.length - 1);
    for (const hidden of SUPERSEDED_PLANT_SECTIONS) expect(slugs).not.toContain(hidden);
    // No level-3 row at the top level; children of Flowering in file order.
    const flowering = category.subcategories.find((sub) => sub.slug === 'flowering-plants');
    expect(flowering?.parentId).toBeNull();
    expect(flowering?.children.map((child) => child.slug)).toEqual(PLANT_TAXONOMY.sections[1]?.children.map((child) => child.slug));
    expect(flowering?.children.every((child) => child.parentId === flowering.id)).toBe(true);
    expect(category.subcategories.find((sub) => sub.slug === 'bonsai')?.children).toEqual([]);
    expect(slugs).not.toContain('roses');
    // Superseded rows were not deleted.
    expect(await prisma.subcategory.count({ where: { slug: { in: [...SUPERSEDED_PLANT_SECTIONS] }, active: false } })).toBe(SUPERSEDED_PLANT_SECTIONS.length);
  });

  it('a section lists and counts the products of its sub-sections; a sub-section only its own; non-plant categories unchanged', async () => {
    const supplier = (await createSupplier()).supplier.id;
    const rose = await createProduct({ supplierId: supplier, name: 'Desi rose', subcategorySlug: 'roses', unitCode: 'PER_PLANT' });
    const motia = await createProduct({ supplierId: supplier, name: 'Motia', subcategorySlug: 'jasmines-fragrant', unitCode: 'PER_PLANT' });
    const mixed = await createProduct({ supplierId: supplier, name: 'Mixed flowering plant', subcategorySlug: 'flowering-plants', unitCode: 'PER_PLANT' });
    const lemon = await createProduct({ supplierId: supplier, name: 'Lemon plant', subcategorySlug: 'citrus-plants', unitCode: 'PER_PLANT' });
    const paver = await createProduct({ supplierId: supplier, name: 'Grey paver', categorySlug: 'pavers-hard-landscaping', subcategorySlug: 'interlocking-pavers' });
    await createProduct({ supplierId: supplier, name: 'Hidden rose', subcategorySlug: 'roses', status: 'INACTIVE' });

    const flowering = await getSubcategory(PLANTS, 'flowering-plants');
    const roses = await getSubcategory(PLANTS, 'roses');
    const fruit = await getSubcategory(PLANTS, 'fruit-plants');
    const plants = await getCategory(PLANTS);
    expect(await listIds(`categoryId=${plants.id}&subcategoryId=${flowering.id}`)).toEqual([rose.id, motia.id, mixed.id].sort());
    expect(await listIds(`subcategoryId=${roses.id}`)).toEqual([rose.id]);
    expect(await listIds(`categoryId=${plants.id}&subcategoryId=${fruit.id}`)).toEqual([lemon.id]);
    expect(await listIds(`categoryId=${plants.id}`)).toEqual([rose.id, motia.id, mixed.id, lemon.id].sort());
    const interlocking = await getSubcategory('pavers-hard-landscaping', 'interlocking-pavers');
    expect(await listIds(`subcategoryId=${interlocking.id}`)).toEqual([paver.id]);

    const category = await plantsCategory();
    const section = category.subcategories.find((sub) => sub.slug === 'flowering-plants');
    expect(section?.counts.products).toBe(3);
    expect(section?.children.find((child) => child.slug === 'roses')?.counts.products).toBe(1);
    expect(section?.children.find((child) => child.slug === 'jasmines-fragrant')?.counts.products).toBe(1);
    expect(category.subcategories.find((sub) => sub.slug === 'fruit-plants')?.counts.products).toBe(1);
    expect(category.counts.products).toBe(4);

    // The categories list carries the same tree; pavers keep their flat subcategories.
    const list = await app.inject({ method: 'GET', url: '/api/v1/catalog/categories' });
    const pavers = (list.json().items as Array<{ slug: string; subcategories: SubDTO[] }>).find((item) => item.slug === 'pavers-hard-landscaping');
    expect(pavers?.subcategories.find((sub) => sub.slug === 'interlocking-pavers')).toMatchObject({ parentId: null, children: [], counts: { products: 1 } });

    // Flat list: sub-sections of a section, and top-level only.
    const children = await app.inject({ method: 'GET', url: `/api/v1/catalog/subcategories?parentId=${flowering.id}` });
    expect((children.json().items as SubDTO[]).map((sub) => sub.slug)).toEqual(PLANT_TAXONOMY.sections[1]?.children.map((child) => child.slug));
    expect((children.json().items as SubDTO[]).find((sub) => sub.slug === 'roses')?.counts.products).toBe(1);
    const top = await app.inject({ method: 'GET', url: `/api/v1/catalog/subcategories?categoryId=${plants.id}&topLevel=true` });
    expect((top.json().items as SubDTO[]).every((sub) => sub.parentId === null)).toBe(true);

    // Cards carry the section path; search by section name still finds products in its sub-sections.
    const card = await app.inject({ method: 'GET', url: `/api/v1/catalog/products?subcategoryId=${roses.id}` });
    expect(card.json().items[0].subcategory).toMatchObject({ slug: 'roses', parentId: flowering.id, parent: { slug: 'flowering-plants', name: 'Flowering plants' } });
    const search = await app.inject({ method: 'GET', url: '/api/v1/catalog/products?q=flowering' });
    expect((search.json().items as Array<{ id: string }>).map((item) => item.id)).toEqual(expect.arrayContaining([rose.id, motia.id, mixed.id]));
  });

  it('the taxonomy step is idempotent and shows a superseded section only while something uses it', async () => {
    const before = await prisma.subcategory.findMany({ orderBy: { id: 'asc' } });
    const again = await applyPlantTaxonomy(prisma);
    expect(again).toMatchObject({ sectionsCreated: 0, subSectionsCreated: 0, updated: 0, legacyReordered: 0, hidden: [], shown: [] });
    const after = await prisma.subcategory.findMany({ orderBy: { id: 'asc' } });
    expect(after.map(({ updatedAt: _u, ...row }) => row)).toEqual(before.map(({ updatedAt: _u, ...row }) => row));

    const legacy = await createProduct({ name: 'Old herb listing', subcategorySlug: 'herbs-vegetables' });
    expect((await applyPlantTaxonomy(prisma)).shown).toEqual(['herbs-vegetables']);
    await prisma.product.update({ where: { id: legacy.id }, data: { subcategoryId: (await getSubcategory(PLANTS, 'culinary-herbs')).id } });
    expect((await applyPlantTaxonomy(prisma)).hidden).toEqual(['herbs-vegetables']);
  });

  it('plant importer: sub-section or section slugs, legacy aliases, palette colours; rejects unknown slugs and colours', async () => {
    const file = join(tmpdir(), `plants-${Date.now()}.json`);
    const entry = (key: string, extra: Record<string, unknown>) => ({
      key,
      name: key.replace(/-/g, ' '),
      aka: [],
      unit: 'PER_PLANT',
      size: 'Medium',
      marketPrice: 1000,
      price: 900,
      sources: [],
      blurb: 'Test plant.',
      ...extra,
    });
    try {
      await writeFile(
        file,
        JSON.stringify([
          entry('test-bougainvillea', { subcategory: 'flowering-climbers', colors: ['red', 'Pink', 'WHITE', 'Orange'], sizes: [{ label: 'Small', description: '8 inch', price: 700 }, { label: 'Medium', description: '12 inch', price: 1200 }] }),
          entry('test-mint', { subcategory: 'herbs-vegetables' }),
          entry('test-bonsai', { subcategory: 'bonsai' }),
          entry('test-fruit', { subcategory: 'fruit-plants' }),
        ]),
      );
      const summary = await seedPlants(prisma, { catalogFile: file });
      expect(summary).toMatchObject({ created: 4, colored: 1, sized: 1, placedInSectionOnly: ['test-mint', 'test-fruit'] });
      const products = await prisma.product.findMany({ where: { name: { startsWith: 'test ' } }, include: { subcategory: true }, orderBy: { name: 'asc' } });
      expect(products.map((product) => [product.name, product.subcategory?.slug])).toEqual([
        ['test bonsai', 'bonsai'],
        ['test bougainvillea', 'flowering-climbers'],
        ['test fruit', 'fruit-plants'],
        ['test mint', 'herb-plants'],
      ]);
      expect(products[1]?.colorOptions).toEqual([
        { name: 'Red', hex: COLOR_PALETTE[0]?.hex },
        { name: 'Pink', hex: COLOR_PALETTE[1]?.hex },
        { name: 'White', hex: COLOR_PALETTE[2]?.hex },
        { name: 'Orange', hex: COLOR_PALETTE[4]?.hex },
      ]);
      expect(products[1]?.price).toBe(700);

      // Idempotent re-run: nothing new, colours unchanged.
      expect(await seedPlants(prisma, { catalogFile: file })).toMatchObject({ created: 0, updated: 4 });

      await writeFile(file, JSON.stringify([entry('test-bad-colour', { subcategory: 'roses', colors: ['Turquoise'] })]));
      await expect(seedPlants(prisma, { catalogFile: file })).rejects.toThrow(/test-bad-colour.*Turquoise/);
      await writeFile(file, JSON.stringify([entry('test-bad-place', { subcategory: 'soil' })]));
      await expect(seedPlants(prisma, { catalogFile: file })).rejects.toThrow(/test-bad-place: unknown subcategory "soil"/);
    } finally {
      await rm(file, { force: true });
    }
  });

  // ---------------------------------------------------------------------------------------------
  // Colours
  // ---------------------------------------------------------------------------------------------

  /** Single-vendor: staff (CATALOG + ORDERS) create the product in the Poday Wala house store via the admin API. */
  async function createColouredProduct(options: { colorOptions?: unknown; sizes?: boolean } = {}) {
    await createHouse();
    const staff = await createUser({ roles: ['ADMIN'], activeRole: 'ADMIN', adminPermissions: ['CATALOG', 'ORDERS'] });
    const supplier = { user: staff };
    const headers = await authHeaders(staff);
    const category = await getCategory(PLANTS);
    const subcategory = await getSubcategory(PLANTS, 'flowering-climbers');
    const unit = await getUnit('PER_PLANT');
    const image = await createMediaRow(supplier.user.id, 'PRODUCT_IMAGE');
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/admin/store/products',
      headers,
      payload: {
        name: 'Bougainvillea',
        categoryId: category.id,
        subcategoryId: subcategory.id,
        unitId: unit.id,
        trackInventory: false,
        images: [{ mediaId: image.id }],
        colorOptions: options.colorOptions ?? ['red', 'Pink', { name: 'white', hex: '#000000' }, 'Orange'],
        ...(options.sizes === false
          ? { price: 900 }
          : {
              variants: [
                { label: 'Small', description: '8 inch pot', price: 900 },
                { label: 'Medium', description: '12 inch pot', price: 1500 },
              ],
            }),
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const live = await app.inject({ method: 'POST', url: `/api/v1/admin/store/products/${created.json().id}/status`, headers, payload: { status: 'ACTIVE' } });
    expect(live.statusCode, live.body).toBe(200);
    return { supplier, headers, product: live.json() as { id: string; colorOptions: Array<{ name: string; hex: string }>; variants: Array<{ id: string; label: string }> } };
  }

  async function addItem(payload: Record<string, unknown>) {
    return app.inject({ method: 'POST', url: '/api/v1/cart/items', headers: await authHeaders(customer), payload });
  }

  it('product colour options: palette names only (canonical name + palette hex), max 12, no duplicates, staff only', async () => {
    const { product, headers } = await createColouredProduct();
    const pink = COLOR_PALETTE.find((color) => color.name === 'Pink');
    expect(product.colorOptions.map((color) => color.name)).toEqual(['Red', 'Pink', 'White', 'Orange']);
    expect(product.colorOptions[1]).toEqual(pink);
    expect(product.colorOptions[2]?.hex).not.toBe('#000000');

    // Catalogue card and product detail expose the colours.
    const card = await app.inject({ method: 'GET', url: `/api/v1/catalog/products?q=bougainvillea` });
    expect(card.json().items[0].colorOptions.map((color: { name: string }) => color.name)).toEqual(['Red', 'Pink', 'White', 'Orange']);
    const detail = await app.inject({ method: 'GET', url: `/api/v1/products/${product.id}` });
    expect(detail.json().colorOptions).toHaveLength(4);
    const palette = await app.inject({ method: 'GET', url: '/api/v1/catalog/colors' });
    expect(palette.json()).toMatchObject({ maxPerProduct: 12, items: COLOR_PALETTE });

    const patch = (payload: Record<string, unknown>, by = headers) => app.inject({ method: 'PATCH', url: `/api/v1/admin/store/products/${product.id}`, headers: by, payload });
    const invalid = await patch({ colorOptions: ['Pink', 'Turquoise'] });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.details.fields['colorOptions.1']).toContain('"Turquoise" is not one of our colours');
    const dup = await patch({ colorOptions: ['Pink', 'pink'] });
    expect(dup.statusCode).toBe(400);
    expect(dup.json().error.details.fields['colorOptions.1']).toBe('Pink is listed twice.');
    const tooMany = await patch({ colorOptions: COLOR_PALETTE.slice(0, 13).map((color) => color.name) });
    expect(tooMany.statusCode).toBe(400);
    expect(tooMany.json().error.message).toBe('Add at most 12 colours.');

    // Only staff with CATALOG edit products (a customer gets 403).
    expect((await patch({ colorOptions: ['Red'] }, await authHeaders(customer))).statusCode).toBe(403);

    const ok = await patch({ colorOptions: ['yellow', 'Red'] });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().colorOptions.map((color: { name: string }) => color.name)).toEqual(['Yellow', 'Red']);
    // Omitting colorOptions keeps them; [] removes them.
    expect((await patch({ name: 'Bougainvillea Plant' })).json().colorOptions).toHaveLength(2);
    expect((await patch({ colorOptions: [] })).json().colorOptions).toEqual([]);
  });

  it('cart: colour required / must be one of the options / rejected without options; one line per product + size + colour', async () => {
    const { product } = await createColouredProduct();
    const medium = product.variants.find((variant) => variant.label === 'Medium')?.id;

    const missing = await addItem({ productId: product.id, variantId: medium, quantity: 1 });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toMatchObject({ message: 'Please choose a colour (Red, Pink, White or Orange).', details: { reason: 'COLOR_REQUIRED' } });
    const wrong = await addItem({ productId: product.id, variantId: medium, color: 'Blue', quantity: 1 });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error.details).toMatchObject({ reason: 'COLOR_INVALID', fields: { color: expect.stringContaining('Red, Pink, White or Orange') } });

    const plain = await createProduct({ name: 'Plain pot' });
    const none = await addItem({ productId: plain.id, color: 'Red', quantity: 1 });
    expect(none.statusCode).toBe(400);
    expect(none.json().error).toMatchObject({ message: 'This product does not come in colours.', details: { reason: 'NO_COLORS' } });

    expect((await addItem({ productId: product.id, variantId: medium, color: 'pink', quantity: 1 })).statusCode).toBe(200);
    expect((await addItem({ productId: product.id, variantId: medium, color: 'PINK', quantity: 2 })).statusCode).toBe(200);
    const cart = await addItem({ productId: product.id, variantId: medium, color: 'Red', quantity: 1 });
    expect(cart.statusCode, cart.body).toBe(200);
    const lines = cart.json().groups[0].items as Array<{ id: string; color: { name: string; hex: string } | null; quantity: number; unitPrice: number; displayName: string }>;
    expect(lines.map((line) => [line.displayName, line.color?.name, line.quantity, line.unitPrice])).toEqual([
      ['Bougainvillea · Medium · Pink', 'Pink', 3, 1500],
      ['Bougainvillea · Medium · Red', 'Red', 1, 1500],
    ]);
    expect(lines[0]?.color?.hex).toBe(COLOR_PALETTE.find((color) => color.name === 'Pink')?.hex);
    expect(await prisma.cartItem.count({ where: { productId: product.id } })).toBe(2);

    const detail = await app.inject({ method: 'GET', url: `/api/v1/products/${product.id}`, headers: await authHeaders(customer) });
    expect(detail.json().cartLines.map((line: { color: string }) => line.color)).toEqual(['Pink', 'Red']);

    // Changing a line's colour to one already in the cart merges the lines; invalid colours are refused.
    const redLine = lines[1]?.id as string;
    const bad = await app.inject({ method: 'PATCH', url: `/api/v1/cart/items/${redLine}`, headers: await authHeaders(customer), payload: { color: 'Teal' } });
    expect(bad.statusCode).toBe(400);
    const merged = await app.inject({ method: 'PATCH', url: `/api/v1/cart/items/${redLine}`, headers: await authHeaders(customer), payload: { color: 'pink' } });
    expect(merged.statusCode, merged.body).toBe(200);
    expect(merged.json().groups[0].items.map((line: { color: { name: string }; quantity: number }) => [line.color.name, line.quantity])).toEqual([['Pink', 4]]);
  });

  it('a cart line whose colour was removed by staff is left out until fixed', async () => {
    const { product, headers } = await createColouredProduct({ sizes: false });
    expect((await addItem({ productId: product.id, color: 'Orange', quantity: 1 })).statusCode).toBe(200);
    await app.inject({ method: 'PATCH', url: `/api/v1/admin/store/products/${product.id}`, headers, payload: { colorOptions: ['Red', 'Pink'] } });
    const cart = await app.inject({ method: 'GET', url: '/api/v1/cart', headers: await authHeaders(customer) });
    expect(cart.json().groups[0].items[0]).toMatchObject({ state: 'UNAVAILABLE', included: false, message: expect.stringContaining('This colour is no longer available') });
  });

  it('orders snapshot the colour: order, staff view, invoice and staff notification show "Bougainvillea · Medium · Pink"', async () => {
    const { product, headers, supplier } = await createColouredProduct();
    const medium = product.variants.find((variant) => variant.label === 'Medium')?.id;
    expect((await addItem({ productId: product.id, variantId: medium, color: 'Pink', quantity: 2 })).statusCode).toBe(200);
    const address = await createAddress(customer.id);
    const result = await checkout(app, customer, address.id);
    expect(result.orderGroup.subtotal).toBe(3000);
    const orderId = result.orderGroup.orders[0]?.id as string;
    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId } });
    expect(item).toMatchObject({ productName: 'Bougainvillea', variantLabel: 'Medium', color: 'Pink', unitPrice: 1500, quantity: 2 });

    // Staff stop offering colours: the order keeps its snapshot.
    expect((await app.inject({ method: 'PATCH', url: `/api/v1/admin/store/products/${product.id}`, headers, payload: { colorOptions: [] } })).statusCode).toBe(200);
    const order = await app.inject({ method: 'GET', url: `/api/v1/orders/${orderId}`, headers: await authHeaders(customer) });
    expect(order.json().items[0]).toMatchObject({ color: 'Pink', colorHex: COLOR_PALETTE.find((color) => color.name === 'Pink')?.hex, displayName: 'Bougainvillea · Medium · Pink' });

    const payment = await payGroup(result.orderGroup.id, customer.id, result.orderGroup.total);
    const supplierView = await app.inject({ method: 'GET', url: `/api/v1/admin/orders/${orderId}`, headers });
    expect(supplierView.statusCode, supplierView.body).toBe(200);
    expect(supplierView.json().items[0]).toMatchObject({ color: 'Pink', displayName: 'Bougainvillea · Medium · Pink' });
    await eventually(async () => (await prisma.notification.count({ where: { userId: supplier.user.id, type: 'NEW_ORDER' } })) === 1);
    const notice = await prisma.notification.findFirstOrThrow({ where: { userId: supplier.user.id, type: 'NEW_ORDER' } });
    expect(notice.body).toContain('Bougainvillea · Medium · Pink × 2');
    const invoice = await prisma.$transaction((tx) => createInvoiceForPayment(tx, payment));
    expect(invoice.lineItems).toEqual(expect.arrayContaining([{ description: 'Bougainvillea · Medium · Pink', quantity: 2, unitPrice: 1500, total: 3000 }]));
  });
});
