# Commerce API (slice COMMERCE): products, cart, checkout, orders, suppliers

Owner: COMMERCE backend. Modules: `src/modules/suppliers` (store, products, delivery, product detail),
`src/modules/cart`, `src/modules/orders` (checkout, orders, ORDER payment handler, jobs).
Contract: `docs/ARCHITECTURE.md` (§2 hard rules, §3 conventions). Tests: `tests/suppliers`, `tests/cart`, `tests/orders`.

| Group | Endpoints |
|---|---|
| Product detail | `GET /api/v1/products/:id` |
| Cart | `GET /api/v1/cart` · `POST /api/v1/cart/items` · `PATCH /api/v1/cart/items/:id` · `DELETE /api/v1/cart/items/:id` · `DELETE /api/v1/cart` |
| Checkout | `POST /api/v1/orders/checkout/preview` · `POST /api/v1/orders/checkout` |
| Customer orders | `GET /api/v1/orders` · `GET /api/v1/orders/groups/:id` · `GET /api/v1/orders/:id` · `POST /api/v1/orders/:id/cancel` · `POST /api/v1/orders/:id/confirm-received` |
| Supplier onboarding & store | `POST /api/v1/supplier/register` · `GET /api/v1/supplier/me` · `PATCH /api/v1/supplier/me` · `GET/PUT /api/v1/supplier/me/delivery-areas` · `GET/POST /api/v1/supplier/me/verification` · `GET/PUT /api/v1/supplier/me/payout` |
| Supplier products | `GET /api/v1/supplier/products` · `POST /api/v1/supplier/products` · `GET /api/v1/supplier/products/:id` · `PATCH /api/v1/supplier/products/:id` · `POST /api/v1/supplier/products/:id/status` · `POST /api/v1/supplier/products/:id/stock` · `GET /api/v1/supplier/products/:id/inventory` |
| Supplier orders | `GET /api/v1/supplier/orders` · `GET /api/v1/supplier/orders/:id` · `POST /api/v1/supplier/orders/:id/status` |
| Supplier reports | `GET /api/v1/supplier/dashboard` · `GET /api/v1/supplier/sales` · `GET /api/v1/supplier/statements` |
| Payments (no HTTP endpoint) | ORDER purpose handler for the PAYMENTS slice (`registerPaymentPurpose('ORDER', …)`) + jobs `orders.expireUnpaid`, `orders.autoComplete` |

Marketplace lists, search, the public storefront (`/store/<id>`) and reviews are CATALOG endpoints (`docs/api/catalog.md`).
Paying is done by the PAYMENTS slice: open `/pay?purpose=ORDER&referenceId=<orderGroupId>`.

---------------------------------------------------------------------------------------------------------

## 1. Conventions

- **Auth.** `Authorization: Bearer <accessToken>`. Product detail is public (optional auth); everything else needs a
  signed-in user. `/api/v1/supplier/**` needs the `SUPPLIER` role **and** a supplier profile (except `/register`).
  Roles and status are re-read from the database on every request. Resources are always looked up through the
  caller (own cart, own orders, own supplier id) - another user's ids answer **404**, never 403 (no existence leak).
- **Errors.** `{ "error": { "code", "message", "details?" } }`. `message` is user-safe - show it as is. Field errors are
  `400 VALIDATION_ERROR` with `details.fields` (`{ "quantity": "The minimum order is 40 sq ft." }`). Module codes are
  listed in §10.
- **Money** is whole PKR (`17800` → "Rs 17,800"). Rates are basis points (`700` = 7%). The server computes every amount;
  the app never sends prices or totals (except `expectedTotal`, which is only compared).
- **Quantities** are numbers. Decimals are allowed only for units measured in AREA, VOLUME, WEIGHT or LENGTH
  (`unit.allowsDecimals: true`, e.g. 60.5 sq ft) with at most 3 decimal places; COUNT, LOAD, PROJECT and TIME units use
  whole numbers. A valid quantity `q` satisfies `q >= min`, `q = min + k × step` (k = 0, 1, 2, …), `q <= max` (when set)
  and `q <= stock` (when stock is tracked). Use `quantityRules` / `quantity` objects (§2) for steppers:
  start at `min`, add/subtract `step`, cap at `maxPurchasable`.
- **Dates** are ISO-8601 UTC strings; show them in Asia/Karachi. `estimatedDeliveryDate` is midnight Asia/Karachi of the day.
- **Pagination**: `page` (1-based), `pageSize` (default 20, max 100) → `{ items, page, pageSize, total, hasMore }`.
- **Honest labels (ARCHITECTURE.md §2 rule 6)** - the app must render: `isDemo: true` → "Sample";
  `isSponsored: true` → "Sponsored"; `supplier.verified: true` → "Verified"; product prices are **confirmed supplier
  prices** (not estimates). `isSimulated` payments are "TEST MODE".
- **Cashless.** There is no cash / cash-on-delivery option anywhere; never show one. Checkout always continues to the
  digital payment screen.
- **Deep links** used in notifications and DTOs: customer order `/order/<orderId>`, checkout `/orders?groupId=<groupId>`,
  product `/product/<productId>`, store `/store/<supplierProfileId>`, supplier order `/supplier/order/<orderId>`,
  pay `/pay?purpose=ORDER&referenceId=<groupId>`, review `/review/new?orderId=&productId=`, dispute `/support/new?orderId=`.

## 2. Shared types

```ts
type UnitDimension = 'COUNT' | 'AREA' | 'VOLUME' | 'WEIGHT' | 'LENGTH' | 'LOAD' | 'PROJECT' | 'TIME';
type UnitDTO = { id: string; code: string /* PER_SQ_FT */; label: string /* "Per sq ft" */; shortLabel: string /* "sq ft" */;
                 dimension: UnitDimension; allowsDecimals: boolean };
type CategoryRefDTO = { id: string; slug: string; name: string; shortName: string; icon: string | null; imageKey: string | null };
type SubcategoryRefDTO = { id: string; slug: string; name: string; kind: 'PRODUCT' | 'SERVICE' | 'BOTH' };
type CatalogRefDTO = { id: string; slug: string; name: string };            // supplier screens

type ProductImageDTO = { id: string; mediaId: string; url: string; width: number; height: number; alt: string | null; sortOrder: number };
type MediaDTO = { id: string; url: string; mimeType: string; width: number; height: number; size: number; kind: MediaKind };

/** Superset of the `supplier` object of CATALOG's ProductCardDTO. */
type SupplierSummaryDTO = {
  id: string; slug: string; name: string; verified: boolean; isDemo: boolean;
  logoUrl: string | null; cityId: string; cityName: string | null;
  ratingAvg: number; ratingCount: number;
  route: string;                    // "/store/<id>"
};

/** Superset of CATALOG's ProductCardDTO (docs/api/catalog.md) - render it with the same ProductCard component. */
type ProductSummaryDTO = {
  id: string; slug: string; name: string;
  image: ProductImageDTO | null; imageUrl: string | null;
  price: number; unit: UnitDTO; unitLabel: string /* "Per sq ft" */;
  compareAtPrice: number | null;    // only when higher than price
  discountPercent: number | null;
  minOrderQty: number; stepQty: number;
  ratingAvg: number; ratingCount: number; soldCount: number; leadTimeDays: number;
  supplier: SupplierSummaryDTO;
  category: CategoryRefDTO; subcategory: SubcategoryRefDTO | null;
  inStock: boolean;                 // ready stock >= minOrderQty (CATALOG semantics)
  stockStatus: 'IN_STOCK' | 'LOW_STOCK' | 'OUT_OF_STOCK';   // untracked (made-to-order) products are IN_STOCK
  isSponsored: boolean; isFeatured: boolean; isDemo: boolean;
  hasVariants: boolean;             // sold in sizes - the customer must choose one
  priceIsFrom: boolean;             // sizes have different prices → show "From Rs <price>"
  variants: ProductVariantDTO[];    // active sizes in display order ([] without sizes)
  route: string;                    // "/product/<id>"
};

/** One size option ("Medium - 10-12 inch pot - Rs 1,500"). See §2a. */
type ProductVariantDTO = {
  id: string; label: string /* "Medium" */; description: string | null /* "10-12 inch pot" */;
  price: number;                    // whole PKR per unit - the price charged for this size
  compareAtPrice: number | null; discountPercent: number | null;   // only when higher than price
  inStock: boolean;                 // can be ordered now (always true when the product does not track stock)
  maxPurchasable: number | null;    // product detail only (null elsewhere / no limit); 0 = sold out
  isDefault: boolean;               // preselect this size (exactly one per product)
  sortOrder: number;
};

type QuantityRulesDTO = {
  min: number; step: number; max: number | null;
  maxPurchasable: number | null;    // largest valid quantity right now (stock + max); null = no limit; 0 = cannot buy
  allowsDecimals: boolean; unitShortLabel: string;
};

/** Delivery quote of ONE supplier for ONE location. */
type DeliveryQuoteDTO = {
  cityId: string; cityName: string; areaId: string | null; areaName: string | null;
  available: boolean;               // the supplier delivers to this exact location (fee & ETA known)
  coverage: 'CITY' | 'AREA' | 'SOME_AREAS' | 'NONE';
                                    // AREA = an area-specific row matched (wins over the whole city row)
                                    // SOME_AREAS = only selected areas of the city are covered (see `areas`)
  fee: number | null;               // supplier area fee (charged once per supplier order for SUPPLIER_AREA_FEE products)
  etaDays: number | null;           // supplier delivery time (product lead time is added separately)
  minOrderAmount: number | null;    // minimum items value for this location
  areas: Array<{ areaId: string; areaName: string; fee: number; etaDays: number; minOrderAmount: number | null }>;
  message: string;                  // e.g. "Rs 2,500 delivery to F-10, Islamabad · about 3 days", "X does not deliver to Lahore."
};

/** Delivery address frozen at checkout. */
type AddressSnapshotDTO = {
  addressId: string | null; label: string | null; contactName: string; contactPhone: string /* E.164 */;
  line1: string; line2: string | null; areaId: string | null; areaName: string | null;
  cityId: string; cityName: string; postalCode: string | null; lat: number | null; lng: number | null; notes: string | null;
};
```

### 2a. Sizes (product variants)

A product may be sold in sizes, e.g. Snake Plant - Small (8 inch pot) Rs 900 · Medium (10-12 inch pot) Rs 1,500 ·
Large (14 inch pot) Rs 2,800. Rules (server-side truth):
- When a product has active sizes, `hasVariants: true` and **every cart line must name one** (`variantId`); the price
  charged at cart, checkout and payment is **always the chosen size's price**. Products without sizes work as before.
- `price` of the product = the **lowest active size price** (listings sort / filter on it; show "From Rs 900" when
  `priceIsFrom`), `compareAtPrice` follows that cheapest size. The server keeps this in sync - suppliers cannot set it.
- Stock is per size and only limits orders when the product tracks inventory (`trackInventory: false` = made / sourced
  to order, no limit). The product's `stockQuantity` is the sum of its active sizes' stock.
- Removing a size deactivates it (never deleted). Orders keep a snapshot: `OrderItemDTO.variantId`, `variantLabel`,
  `displayName` ("Snake Plant · Medium") and `unitPrice` stay as ordered even if the supplier renames, re-prices or
  removes the size later. Cart lines of a removed size become `UNAVAILABLE` ("This size is no longer available…");
  cart lines without a size of a product that later gained sizes also become `UNAVAILABLE` ("…add it again with the size").
- Invoices of ORDER payments list each item with its size ("Snake Plant · Medium", quantity, unit price) and one
  delivery line per supplier; supplier `NEW_ORDER` notifications list the items with sizes.

### 2b. Colours

Some products are sold in colours (Bougainvillea: Red / Pink / White / Orange). Rules (server-side truth):
- `colorOptions: Array<{ name, hex }>` on every product DTO (cards, summaries, detail, supplier view); `[]` = no colour
  choice. Names come only from the shared palette (`GET /api/v1/catalog/colors`: Red, Pink, White, Yellow, Orange,
  Purple, Lavender, Blue, Peach, Maroon, Magenta, Mixed, Green, Variegated, Black); `hex` is the palette swatch. At most 12.
- When a product has colours **every cart line must name one** (`color`, matched ignoring case and stored as the
  palette name). The **price never depends on the colour** (the size / product price applies). Sending `color` for a
  product without colours is rejected.
- A cart line is unique per product + size + colour. Orders keep a snapshot `OrderItemDTO.color` (+ `colorHex`), and
  `displayName` reads "Bougainvillea · Medium · Pink" everywhere (cart, checkout, orders, supplier orders, invoices,
  notifications). If the supplier later removes a colour (or all colours), cart lines with it become `UNAVAILABLE`
  ("This colour is no longer available…"); lines without a colour of a product that gained colours also become
  `UNAVAILABLE`. Past orders are unaffected.

**Delivery charges.** Each product has a `deliveryChargeType`:
`SUPPLIER_AREA_FEE` (default) - the supplier's area fee, charged **once per supplier order** when at least one ordered
line uses it · `FREE` - no charge · `FIXED_PER_LINE` - `deliveryCharge` once for the line · `PER_UNIT` -
`deliveryCharge × quantity` (rounded half-up). A supplier never delivers outside its delivery areas, whatever the type.
A matching area row wins over the whole-city row; with only a city known, only whole-city rows apply.

---------------------------------------------------------------------------------------------------------

## 3. Product detail

### `GET /api/v1/products/:id?cityId=&areaId=` - optional auth

Only **purchasable** products are returned to customers: status ACTIVE, active category, supplier APPROVED and not
suspended, and (when stock is tracked) `stockQuantity >= minOrderQty`. Anything else answers **404**; a listed product
that is merely out of stock answers `404` with `details: { reason: "OUT_OF_STOCK" }` so the app can say "Out of stock".
The product's own supplier and admins with the CATALOG permission (or SUPER_ADMIN) also see non-purchasable products
(`purchasable: false` + `availability`).

Delivery is quoted for `?cityId` (+ optional `?areaId`, which must belong to the city - else 400), otherwise for the
signed-in user's default address, otherwise for the user's profile city; `delivery: null` when no location is known.

```ts
type ProductDetailDTO = ProductSummaryDTO & {
  description: string | null;
  specs: Array<{ key: string; value: string }>;
  images: ProductImageDTO[];                      // all photos, cover first
  quantity: QuantityRulesDTO;                     // maxPurchasable is 0 when not purchasable
  leadTimeDays: number;
  deliveryCharge: { type: 'SUPPLIER_AREA_FEE' | 'FREE' | 'FIXED_PER_LINE' | 'PER_UNIT'; amount: number; label: string };
  delivery: DeliveryQuoteDTO | null;
  deliversTo: Array<{ cityId: string; cityName: string; wholeCity: boolean; areaCount: number }>; // ACTIVE cities only
  purchasable: boolean;
  availability: { code: 'AVAILABLE' | 'OUT_OF_STOCK' | 'NOT_LISTED' | 'SUPPLIER_UNAVAILABLE'; message: string };
  status: ProductStatus;                          // always ACTIVE for customers
  variants: ProductVariantDTO[];                  // with maxPurchasable per size (§2a)
  inCart: { itemId: string; quantity: number; variantId: string | null; color: string | null } | null;   // signed-in users: first line of this product
  cartLines: Array<{ itemId: string; quantity: number; variantId: string | null; color: string | null }>; // every line (one per size + colour)
  viewer: { isOwner: boolean; isAdmin: boolean };
  similar: ProductSummaryDTO[];                   // ≤ 8 purchasable products of the same subcategory (else category)
};
```

Example (demo seed, signed in as the sample customer whose default address is in F-10, Islamabad):

```json
{
  "id": "01a1ff30-6174-72f1-a7a8-4ca26ecf9e95",
  "slug": "interlocking-paver-tuff-tile-60-mm-grey",
  "name": "Interlocking paver (tuff tile) 60 mm, grey",
  "image": { "id": "01a1ff30-61d5-…", "mediaId": "01a1ff30-61d3-…", "url": "http://localhost:4000/media/a6d4….jpg", "width": 800, "height": 800, "alt": "Interlocking paver (tuff tile) 60 mm, grey (sample photo)", "sortOrder": 0 },
  "imageUrl": "http://localhost:4000/media/a6d4….jpg",
  "price": 85,
  "unit": { "id": "…", "code": "PER_SQ_FT", "label": "Per sq ft", "shortLabel": "sq ft", "dimension": "AREA", "allowsDecimals": true },
  "unitLabel": "Per sq ft",
  "compareAtPrice": null, "discountPercent": null,
  "minOrderQty": 100, "stepQty": 10,
  "ratingAvg": 4, "ratingCount": 1, "soldCount": 0, "leadTimeDays": 3,
  "supplier": { "id": "01a1ff30-5e6b-…", "slug": "sample-pindi-tuff-tiles", "name": "Sample - Pindi Tuff Tiles & Pavers", "verified": true, "isDemo": true, "logoUrl": null, "cityId": "…", "cityName": "Rawalpindi", "ratingAvg": 0, "ratingCount": 0, "route": "/store/01a1ff30-5e6b-…" },
  "category": { "id": "…", "slug": "pavers-hard-landscaping", "name": "Pavers & Hard Landscaping", "shortName": "Pavers", "icon": "brick-wall", "imageKey": "category.pavers-hard-landscaping" },
  "subcategory": { "id": "…", "slug": "interlocking-pavers", "name": "Interlocking pavers", "kind": "PRODUCT" },
  "inStock": true, "stockStatus": "IN_STOCK", "isSponsored": false, "isFeatured": true, "isDemo": true,
  "route": "/product/01a1ff30-6174-72f1-a7a8-4ca26ecf9e95",
  "description": "Sample listing for testing. Machine-pressed concrete interlocking pavers.",
  "specs": [{ "key": "Thickness", "value": "60 mm" }, { "key": "Colour", "value": "Grey" }, { "key": "Use", "value": "Pathways, patios" }],
  "images": [{ "id": "…", "mediaId": "…", "url": "…", "width": 800, "height": 800, "alt": "…", "sortOrder": 0 }],
  "quantity": { "min": 100, "step": 10, "max": null, "allowsDecimals": true, "unitShortLabel": "sq ft", "maxPurchasable": 30000 },
  "deliveryCharge": { "type": "SUPPLIER_AREA_FEE", "amount": 0, "label": "Supplier's delivery fee for your area" },
  "delivery": { "cityId": "…", "cityName": "Islamabad", "areaId": "…", "areaName": "F-10", "available": true, "coverage": "CITY", "fee": 2500, "etaDays": 3, "minOrderAmount": 15000, "areas": [], "message": "Rs 2,500 delivery to F-10, Islamabad · about 3 days" },
  "deliversTo": [{ "cityId": "…", "cityName": "Islamabad", "wholeCity": true, "areaCount": 0 }, { "cityId": "…", "cityName": "Rawalpindi", "wholeCity": true, "areaCount": 0 }],
  "purchasable": true,
  "availability": { "code": "AVAILABLE", "message": "Available" },
  "status": "ACTIVE",
  "inCart": null,
  "viewer": { "isOwner": false, "isAdmin": false },
  "similar": []
}
```

Errors: `400 VALIDATION_ERROR` (bad id / cityId / areaId), `401` (invalid token sent), `404 NOT_FOUND` (+ `details.reason: "OUT_OF_STOCK"`).

UI notes: show `delivery.message`; when `delivery.minOrderAmount` is set show "Minimum order Rs X for delivery to <city>";
when `coverage` is `SOME_AREAS` list `delivery.areas`; when `NONE` warn that the supplier does not deliver there (adding
to the cart is still allowed - the customer may pick another address later; checkout leaves such lines out).
When `viewer.isOwner` is true (a supplier viewing its own product) hide "Add to cart" (the API answers `403 OWN_PRODUCT`)
and show the status / an "Edit in supplier app" link instead. Quantity stepper: §1.

---------------------------------------------------------------------------------------------------------

## 4. Cart (signed-in users)

A server-backed cart: one per user, one line per product **and size** (§2a). Every endpoint returns the freshly evaluated **CartDTO**.
Every endpoint accepts the same optional location query: `?addressId=` (must be the caller's address, else 404) **or**
`?cityId=` (+ `&areaId=`). Without one the cart is quoted for the default address, then the profile city, else
delivery is unknown (`deliverTo: null`, `deliveryFee: null`, issue `NO_DELIVERY_LOCATION`, `canCheckout: false`).

**Evaluation (live product state, server truth).** For each line:
- not purchasable (inactive, supplier unavailable, out of stock) → `state: "UNAVAILABLE"`, excluded;
- requested more than can be bought now (stock / max) → `ADJUSTED` down to the largest valid quantity (still ordered;
  `quantity` < `requestedQuantity`, warning issue). Off the step grid after the supplier changed the rules → `ADJUSTED` down;
- below a (new) minimum / otherwise invalid → `INVALID_QUANTITY`, excluded until the customer edits it;
- for a known location: supplier does not deliver there → all its lines `NOT_DELIVERABLE`; supplier subtotal below the
  area's `minOrderAmount` → all its lines `BELOW_MIN_ORDER` (message says how much to add).
Excluded lines stay in the cart; checkout orders included lines only.

```ts
type CartLineState = 'OK' | 'ADJUSTED' | 'UNAVAILABLE' | 'INVALID_QUANTITY' | 'NOT_DELIVERABLE' | 'BELOW_MIN_ORDER';
type CartLineDTO = {
  id: string;                       // cart item id → PATCH/DELETE /cart/items/:id
  productId: string;
  product: ProductSummaryDTO;       // product.price is the "from" price; unitPrice below is what is charged
  variantId: string | null;         // the chosen size (null without sizes)
  variant: { id: string; label: string; description: string | null } | null;
  color: { name: string; hex: string | null } | null; // the chosen colour (null without colours) - never changes unitPrice
  displayName: string;              // "Bougainvillea · Medium · Pink" (product name without sizes / colours)
  quantity: number;                 // used for totals and ordered at checkout
  requestedQuantity: number;        // stored in the cart
  unitPrice: number; lineTotal: number /* unitPrice × quantity */;
  deliveryCharge: number;           // per-line charge (FIXED_PER_LINE / PER_UNIT) when included, else 0
  deliveryChargeType: 'SUPPLIER_AREA_FEE' | 'FREE' | 'FIXED_PER_LINE' | 'PER_UNIT';
  quantityRules: QuantityRulesDTO;
  state: CartLineState; included: boolean; message: string | null;
};
type CartGroupDTO = {               // one per supplier
  supplier: SupplierSummaryDTO; items: CartLineDTO[];
  delivery: DeliveryQuoteDTO | null;
  subtotal: number;                 // included lines
  deliveryFee: number | null;       // null = no location known
  total: number;
  etaDays: number | null;           // supplier ETA + longest product lead time
  canCheckout: boolean;             // at least one line of this supplier will be ordered
};
type CartIssueDTO = { code: CartLineState | 'NO_DELIVERY_LOCATION'; severity: 'WARNING' | 'ERROR'; message: string;
                      itemId?: string; productId?: string; supplierId?: string };
type CartDTO = {
  id: string | null;
  deliverTo: { source: 'ADDRESS' | 'CITY' | 'DEFAULT_ADDRESS' | 'PROFILE_CITY'; addressId: string | null; label: string | null;
               cityId: string; cityName: string; areaId: string | null; areaName: string | null } | null;
  groups: CartGroupDTO[];
  issues: CartIssueDTO[];           // WARNING = still ordered, ERROR = left out until fixed
  totals: { itemCount: number; includedItemCount: number; subtotal: number; deliveryTotal: number | null; total: number };
  canCheckout: boolean;             // location known and at least one line included
  updatedAt: string | null;
};
```

### `GET /api/v1/cart?addressId=|cityId=&areaId=`
Response `CartDTO`. Example (one line below the supplier's minimum order for Islamabad):

```json
{
  "id": "01a1ff69-dbb9-…",
  "deliverTo": { "source": "DEFAULT_ADDRESS", "addressId": "01a1ff30-6671-…", "label": "Home (sample)", "cityId": "…", "cityName": "Islamabad", "areaId": "…", "areaName": "F-10" },
  "groups": [{
    "supplier": { "id": "01a1ff30-5e6b-…", "name": "Sample - Pindi Tuff Tiles & Pavers", "…": "SupplierSummaryDTO" },
    "items": [{
      "id": "01a1ff69-dbd1-…", "productId": "01a1ff30-6174-…", "product": { "…": "ProductSummaryDTO" },
      "quantity": 150, "requestedQuantity": 150, "unitPrice": 85, "lineTotal": 12750,
      "deliveryCharge": 0, "deliveryChargeType": "SUPPLIER_AREA_FEE",
      "quantityRules": { "min": 100, "step": 10, "max": null, "allowsDecimals": true, "unitShortLabel": "sq ft", "maxPurchasable": 30000 },
      "state": "BELOW_MIN_ORDER", "included": false,
      "message": "Sample - Pindi Tuff Tiles & Pavers needs a minimum order of Rs 15,000 to deliver to Islamabad. Add Rs 2,250 more from this store."
    }],
    "delivery": { "cityName": "Islamabad", "areaName": "F-10", "available": true, "coverage": "CITY", "fee": 2500, "etaDays": 3, "minOrderAmount": 15000, "areas": [], "message": "Rs 2,500 delivery to F-10, Islamabad · about 3 days", "…": "…" },
    "subtotal": 0, "deliveryFee": 0, "total": 0, "etaDays": 6, "canCheckout": false
  }],
  "issues": [{ "code": "BELOW_MIN_ORDER", "severity": "ERROR", "message": "Sample - Pindi Tuff Tiles & Pavers needs a minimum order of Rs 15,000 …", "supplierId": "01a1ff30-5e6b-…" }],
  "totals": { "itemCount": 1, "includedItemCount": 0, "subtotal": 0, "deliveryTotal": 0, "total": 0 },
  "canCheckout": false,
  "updatedAt": "2026-11-21T18:41:30.066Z"
}
```

### `POST /api/v1/cart/items` - body `{ productId: uuid, variantId?: uuid | null, color?: string | null, quantity: number (> 0) }`
Adds to the cart; when the product (and size and colour) is already there the quantities are **added** (the sum is validated). → `200 CartDTO`.
`color` is **required** when the product has `colorOptions` and must be one of them (any case; stored as the palette
name). Colour errors are `400 VALIDATION_ERROR` with `details.fields.color` and `details.reason`: `COLOR_REQUIRED`
("Please choose a colour (Red, Pink, White or Orange)."), `COLOR_INVALID` ("This product comes in Red, Pink, White or
Orange. Please choose one of these colours."), `NO_COLORS` ("This product does not come in colours.").
`variantId` is **required** when the product has sizes and must be one of its active sizes; stock / max checks use that
size. Size errors are `400 VALIDATION_ERROR` with `details.fields.variantId` and `details.reason`:
`VARIANT_REQUIRED` ("Please choose a size (Small, Medium or Large)."), `VARIANT_MISMATCH` ("This size doesn't belong to
this product. Please choose one of its sizes."), `VARIANT_INACTIVE` ("This size is no longer available…"), `NO_VARIANTS`
("This product does not come in sizes.").
Errors: `400 VALIDATION_ERROR` (`details.fields.quantity` + `details.reason`: `BELOW_MIN` | `STEP` | `ABOVE_MAX` |
`DECIMALS` | `INVALID`; messages like "The minimum order is 40 sq ft.", "Order in steps of 4 sq ft (40, 44, 48 …).",
"This product is sold per plant. Use whole numbers.", "Use at most 3 decimal places."), `404` (unknown product),
`409 PRODUCT_UNAVAILABLE` (`details.reason` = availability code), `409 OUT_OF_STOCK` ("Only 300 sq ft can be ordered
right now."), `409 CART_FULL` (50 different products max), `403 OWN_PRODUCT` (a supplier cannot buy from its own store).
Rate limit 120/min.

### `PATCH /api/v1/cart/items/:id` - body `{ quantity?: number, color?: string | null }` (at least one)
Sets the line quantity and/or changes its colour (same validation and errors as above; `404` when the line is not in the
caller's cart). Changing to a colour already in the cart for the same product + size merges the two lines. → `200 CartDTO`.

### `DELETE /api/v1/cart/items/:id` → `200 CartDTO` (404 when not in the caller's cart)
### `DELETE /api/v1/cart` → `200 CartDTO` (empty)

---------------------------------------------------------------------------------------------------------

## 5. Checkout

### `POST /api/v1/orders/checkout/preview` - auth - body `{ addressId: uuid, discountCode?: string }`
Server-computed preview for the address: per-supplier subtotal, delivery and totals, exactly what `POST /checkout` will
order now. Read-only.

```ts
type CheckoutGroupDTO = {
  supplier: SupplierSummaryDTO; items: CartLineDTO[];          // included lines only
  delivery: DeliveryQuoteDTO | null;
  subtotal: number; deliveryFee: number; discount: number; total: number;
  etaDays: number | null; estimatedDeliveryDate: string | null;
};
type ExcludedItemDTO = { itemId: string; productId: string; productName: string; variantLabel: string | null; color: string | null; displayName: string /* "Bougainvillea · Medium · Pink" */;
                         state: CartLineState; message: string | null };
type DiscountDTO = { code: string; status: 'APPLIED' | 'INVALID'; amount: number; message: string /* "Rs 2,000 off" | "This code has expired." */ };
type CheckoutPreviewDTO = {
  address: AddressSnapshotDTO;
  groups: CheckoutGroupDTO[];
  excludedItems: ExcludedItemDTO[];   // stay in the cart, not ordered
  issues: CartIssueDTO[];
  discount: DiscountDTO | null;       // null when no code was sent
  totals: { itemCount: number; subtotal: number; deliveryTotal: number; discountTotal: number; total: number };
  paymentWindowMinutes: number;       // setting orders.paymentWindowMinutes (default 30)
  canCheckout: boolean;
  requiresPhoneVerification: boolean; // true → POST /checkout will answer PHONE_VERIFICATION_REQUIRED
  paymentNote: string;                // "Pay securely on the next step with JazzCash, Easypaisa, Raast or a debit/credit card."
};
```

Example:

```json
{
  "address": { "addressId": "01a1ff30-6671-…", "label": "Home (sample)", "contactName": "Sample Customer Ayesha", "contactPhone": "+923000000101", "line1": "Sample house 12, Street 5", "line2": null, "areaId": "…", "areaName": "F-10", "cityId": "…", "cityName": "Islamabad", "postalCode": null, "lat": null, "lng": null, "notes": null },
  "groups": [{
    "supplier": { "id": "01a1ff30-5e6b-…", "name": "Sample - Pindi Tuff Tiles & Pavers", "…": "…" },
    "items": [{ "id": "01a1ff69-dbd1-…", "quantity": 180, "lineTotal": 15300, "…": "CartLineDTO" }],
    "delivery": { "cityName": "Islamabad", "areaName": "F-10", "available": true, "coverage": "CITY", "fee": 2500, "etaDays": 3, "minOrderAmount": 15000, "…": "…" },
    "subtotal": 15300, "deliveryFee": 2500, "discount": 0, "total": 17800,
    "etaDays": 6, "estimatedDeliveryDate": "2026-11-26T19:00:00.000Z"
  }],
  "excludedItems": [], "issues": [], "discount": null,
  "totals": { "itemCount": 1, "subtotal": 15300, "deliveryTotal": 2500, "discountTotal": 0, "total": 17800 },
  "paymentWindowMinutes": 30, "canCheckout": true, "requiresPhoneVerification": false,
  "paymentNote": "Pay securely on the next step with JazzCash, Easypaisa, Raast or a debit/credit card."
}
```

**Discount codes** (`DiscountCode.appliesTo = ORDERS`) are validated by the PAYMENTS promotions service on the
**items subtotal** (active, inside its window, usage / per-user limits, minimum amount; PERCENT codes capped by
`maxDiscount`; at least Rs 1 always remains to pay). Unpaid checkouts that already hold the code count towards the
per-user limit. `discount.status: "INVALID"` comes with a user-safe `message` (show it under the code field) and
`amount: 0`. The discount is split over the supplier orders (`discount` per group/order) and is **funded by Poday Wala**:
suppliers are paid on the full order value. The code is redeemed when the payment succeeds. Codes are never entered on
the payment screen for orders.

Errors: `404` (address not the caller's), `400 CITY_NOT_SERVED` (address city not ACTIVE), `400 VALIDATION_ERROR`
(address contact phone invalid), `409 CART_EMPTY`. An invalid discount code is NOT an error here (see `discount`).

### `POST /api/v1/orders/checkout` - auth + **verified phone** - header `Idempotency-Key: <uuid>` (send one per "Place order" attempt)
Body `{ addressId: uuid, discountCode?: string, notes?: string (≤ 500, delivery instructions), expectedTotal?: number }`.

In ONE transaction: re-evaluates the cart (same rules as the preview), creates one **OrderGroup** (`AWAITING_PAYMENT`,
`expiresAt = now + orders.paymentWindowMinutes`) and one **Order per supplier** with item snapshots (name, unit,
unit price, quantity, line total, per-line delivery charge) and commission snapshots, **reserves stock** with conditional
updates (never oversells; concurrent buyers of the last unit → exactly one succeeds), removes the ordered lines from
the cart (excluded lines stay) and stores the response for the idempotency key.

→ `201`
```ts
type CheckoutResultDTO = {
  orderGroup: OrderGroupDTO;                                   // §6
  payment: { purpose: 'ORDER'; referenceId: string /* orderGroup.id */; amount: number; currency: 'PKR'; expiresAt: string | null };
  excludedItems: ExcludedItemDTO[];
};
```
Example (abridged):
```json
{
  "orderGroup": {
    "id": "01a1ff6a-2fec-…", "ref": "PW-CHK-01KHD3", "status": "AWAITING_PAYMENT",
    "subtotal": 15300, "deliveryTotal": 2500, "discountTotal": 0, "total": 17800, "notes": "Call before arriving",
    "paidAt": null, "expiresAt": "2026-11-21T19:11:51.423Z", "createdAt": "2026-11-21T18:41:51.596Z",
    "address": { "…": "AddressSnapshotDTO" },
    "orders": [{
      "id": "01a1ff6a-300a-…", "ref": "PW-ORD-JWBNW1", "groupId": "01a1ff6a-2fec-…", "status": "AWAITING_PAYMENT",
      "supplier": { "…": "SupplierSummaryDTO" }, "itemCount": 1,
      "items": [{ "id": "…", "productId": "01a1ff30-6174-…", "productName": "Interlocking paver (tuff tile) 60 mm, grey", "unitLabel": "sq ft", "unitPrice": 85, "quantity": 180, "lineTotal": 15300, "deliveryCharge": 0, "imageUrl": "http://localhost:4000/media/a6d4….jpg", "productRoute": "/product/01a1ff30-6174-…" }],
      "subtotal": 15300, "deliveryFee": 2500, "discount": 0, "total": 17800,
      "estimatedDeliveryDate": "2026-11-26T19:00:00.000Z", "paidAt": null, "deliveredAt": null, "completedAt": null, "cancelledAt": null,
      "createdAt": "2026-11-21T18:41:51.626Z", "route": "/order/01a1ff6a-300a-…"
    }],
    "payment": { "purpose": "ORDER", "referenceId": "01a1ff6a-2fec-…", "amount": 17800, "canPay": true, "expiresAt": "2026-11-21T19:11:51.423Z" }
  },
  "payment": { "purpose": "ORDER", "referenceId": "01a1ff6a-2fec-…", "amount": 17800, "currency": "PKR", "expiresAt": "2026-11-21T19:11:51.423Z" },
  "excludedItems": []
}
```

Then navigate to `/pay?purpose=ORDER&referenceId=<orderGroup.id>&returnTo=<route>` with `returnTo` =
`/order/<orders[0].id>` when the checkout has one order, else `/orders?groupId=<orderGroup.id>`.

**Idempotency.** Same key + same body → the stored `201` response is replayed (header `idempotent-replayed: true`), also
for a concurrent duplicate. Same key + different body → `409 IDEMPOTENCY_KEY_REUSED`. A failed checkout stores nothing,
so the same key may be retried. A non-UUID key → `400`. Without the header, duplicates are still prevented by the cart
lock (the second request finds the lines already ordered).

Errors: `403 PHONE_VERIFICATION_REQUIRED` (→ `/onboarding/verify-phone?returnTo=/checkout`), `404` address,
`400 CITY_NOT_SERVED`, `409 CART_EMPTY`, `409 NOTHING_TO_CHECKOUT` (every line is excluded; `details.issues`),
`409 CHECKOUT_CHANGED` (`expectedTotal` ≠ server total → show `details.total`, refresh the preview),
`409 DISCOUNT_INVALID` (the code sent is not valid any more; `details.fields.discountCode` = message - remove it or retry),
`409 OUT_OF_STOCK` (someone bought the stock meanwhile; `details.productId`, `details.available`; nothing was created),
`409 TOO_MANY_UNPAID_ORDERS` (setting `orders.maxUnpaidCheckouts`, default 3), `409 IDEMPOTENCY_KEY_REUSED`,
`409 IDEMPOTENCY_IN_PROGRESS`, `429` (20/min).

---------------------------------------------------------------------------------------------------------

## 6. Customer orders

One **checkout = one OrderGroup = one payment**, split into one **Order per supplier**.

| OrderGroupStatus | Meaning |
|---|---|
| `AWAITING_PAYMENT` | placed, stock held until `expiresAt` |
| `PAID` | payment verified |
| `PARTIALLY_REFUNDED` / `REFUNDED` | some / all orders refunded |
| `CANCELLED` | the customer cancelled before paying (or an item sold out before a retry) |
| `EXPIRED` | not paid in time (stock released) |

| OrderStatus | Who moves it |
|---|---|
| `AWAITING_PAYMENT` → `PAID` | payment verified (system) |
| `PAID` → `CONFIRMED` → `PROCESSING` → `OUT_FOR_DELIVERY` → `DELIVERED` | supplier, one step at a time |
| `DELIVERED` (or `OUT_FOR_DELIVERY`) → `COMPLETED` | customer confirms, or automatically 3 days after delivery |
| `PAID` / `CONFIRMED` / `PROCESSING` → `CANCELLED` → `REFUND_PENDING` | supplier (reason) or customer (only `PAID`) - full refund requested |
| `REFUND_PENDING` → `REFUNDED` | refund completed (PAYMENTS) |
| `AWAITING_PAYMENT` → `CANCELLED` | customer cancels the unpaid checkout / it expires |

```ts
type OrderItemDTO = { id: string; productId: string; productName: string;
                      variantId: string | null; variantLabel: string | null /* "Medium" - snapshot */;
                      color: string | null /* "Pink" - snapshot */; colorHex: string | null /* palette swatch */;
                      displayName: string /* "Bougainvillea · Medium · Pink" */;
                      unitLabel: string /* "sq ft" */; unitPrice: number /* size price snapshot */;
                      quantity: number; lineTotal: number; deliveryCharge: number; imageUrl: string | null; productRoute: string };
type OrderSummaryDTO = {
  id: string; ref: string /* PW-ORD-XXXXXX */; groupId: string; status: OrderStatus;
  supplier: SupplierSummaryDTO; itemCount: number; items: OrderItemDTO[];
  subtotal: number; deliveryFee: number; discount: number /* platform-funded */; total: number /* customer pays */;
  estimatedDeliveryDate: string | null; paidAt: string | null; deliveredAt: string | null; completedAt: string | null;
  cancelledAt: string | null; createdAt: string; route: string /* /order/<id> */;
};
type OrderGroupDTO = {
  id: string; ref: string /* PW-CHK-XXXXXX */; status: OrderGroupStatus;
  subtotal: number; deliveryTotal: number; discountTotal: number; total: number; notes: string | null;
  paidAt: string | null; expiresAt: string | null; createdAt: string;
  address: AddressSnapshotDTO; orders: OrderSummaryDTO[];
  payment: { purpose: 'ORDER'; referenceId: string; amount: number; canPay: boolean; expiresAt: string | null };
};
```

### `GET /api/v1/orders?status=&groupStatus=&page=&pageSize=` - auth
The caller's checkouts (newest first) with their orders → `Paginated<OrderGroupDTO>`.
`status` = comma-separated OrderStatus list (checkouts containing at least one such order), `groupStatus` =
comma-separated OrderGroupStatus list. Suggested tabs: Active `status=AWAITING_PAYMENT,PAID,CONFIRMED,PROCESSING,OUT_FOR_DELIVERY,DELIVERED`,
Completed `status=COMPLETED`, Cancelled `status=CANCELLED,REFUND_PENDING,REFUNDED`.

### `GET /api/v1/orders/groups/:id` - auth
One checkout (use it for `/orders?groupId=`): `OrderGroupDTO & { latestPayment: OrderPaymentDTO | null; invoiceId: string | null }`. 404 if not the caller's.

### `GET /api/v1/orders/:id` - auth
```ts
type OrderPaymentDTO = { id: string; ref: string; status: PaymentStatus; method: 'JAZZCASH' | 'EASYPAISA' | 'RAAST' | 'CARD';
                         amount: number; paidAt: string | null; isSimulated: boolean /* show "TEST MODE" */ };
type TimelineEventDTO = { id: string; fromStatus: OrderStatus | null; status: OrderStatus; note: string | null;
                          actor: 'CUSTOMER' | 'SUPPLIER' | 'ADMIN' | 'SYSTEM'; at: string };
type CustomerOrderDetailDTO = OrderSummaryDTO & {
  group: { id: string; ref: string; status: OrderGroupStatus; total: number; orderCount: number; paidAt: string | null; expiresAt: string | null };
  deliveryAddress: AddressSnapshotDTO;
  notes: string | null;                          // the customer's delivery instructions
  items: Array<OrderItemDTO & { canReview: boolean; reviewId: string | null; reviewRoute: string | null }>;
  timeline: TimelineEventDTO[];                  // oldest first
  payment: OrderPaymentDTO | null;               // the successful payment, else the latest attempt
  invoiceId: string | null;                      // → /invoice/<id> (PAYMENTS)
  confirmedAt: string | null; cancelledReason: string | null; supplierNote: string | null;
  refund: { status: 'PENDING' | 'REQUESTED' | 'APPROVED' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'REJECTED'; amount: number;
            requestedAt: string | null; refundId: string | null } | null;
            // REQUESTED/APPROVED/PROCESSING = finance is processing it; PENDING = no refund record yet (handled manually)
  autoCompleteAt: string | null;                 // DELIVERED orders complete automatically at this time
  actions: {
    canPay: boolean; payRoute: string | null;    // "/pay?purpose=ORDER&referenceId=<groupId>"
    canCancel: boolean; cancelScope: 'CHECKOUT' | 'ORDER' | null;   // CHECKOUT = the whole unpaid checkout is cancelled
    canConfirmReceived: boolean;
    canReviewSupplier: boolean; reviewSupplierRoute: string | null; // "/review/new?orderId=<id>"
    canOpenDispute: boolean; disputeRoute: string | null;           // "/support/new?orderId=<id>"
  };
};
```
Example `actions` of an unpaid order: `{ "canPay": true, "payRoute": "/pay?purpose=ORDER&referenceId=01a1ff6a-2fec-…", "canCancel": true, "cancelScope": "CHECKOUT", "canConfirmReceived": false, "canReviewSupplier": false, "reviewSupplierRoute": null, "canOpenDispute": false, "disputeRoute": null }`.
Reviews (`canReview`) are possible once the order is `DELIVERED` or `COMPLETED` and the caller has not reviewed that product
for this order yet (`/review/new?orderId=&productId=`).

### `POST /api/v1/orders/:id/cancel` - auth - body `{ reason: string (3-500) }` → `200 CustomerOrderDetailDTO`
- `AWAITING_PAYMENT`: the **whole unpaid checkout** is cancelled (all its orders `CANCELLED`, stock released).
  `409 PAYMENT_IN_PROGRESS` while a payment attempt is pending - ask the customer to wait.
- `PAID` (supplier has not confirmed yet): this order → `REFUND_PENDING` (stock released, a full refund of `total` is
  requested through the PAYMENTS refunds service - `refund.status: "REQUESTED"` - and the supplier is notified
  "Do not dispatch it"). The rest of the checkout is unaffected. The order becomes `REFUNDED` when finance completes it.
- otherwise `409 ORDER_NOT_CANCELLABLE` ("The supplier has already confirmed this order… Contact support…" → offer `disputeRoute`).

### `POST /api/v1/orders/:id/confirm-received` - auth → `200 CustomerOrderDetailDTO`
`DELIVERED` (or `OUT_FOR_DELIVERY`, when the goods arrived before the supplier updated the status) → `COMPLETED`; the
supplier's commission record becomes `EARNED`; supplier notified. Idempotent on `COMPLETED`. Otherwise `409 ORDER_NOT_DELIVERED`.

---------------------------------------------------------------------------------------------------------

## 7. Paying for an order (ORDER payment purpose - for the app and the PAYMENTS slice)

Registered in `src/modules/orders/register.ts`; `referenceId` = OrderGroup id.

- **resolvePayable** → `{ amount: group.total, description: "Poday Wala order PW-CHK-…: 2 items from 1 supplier" }` for the
  group's customer while `AWAITING_PAYMENT` and not past `expiresAt`. Errors (surface through PAYMENTS endpoints):
  `404 NOT_FOUND` (not the payer's), `409 ALREADY_PAID`, `409 ORDER_CANCELLED`, `409 CHECKOUT_EXPIRED`,
  `409 OUT_OF_STOCK` (an earlier attempt failed, its stock was released and is gone now - the checkout is cancelled).
  If an earlier attempt failed, the stock is reserved again here before the new attempt.
- **onSucceeded** (idempotent): group & orders `PAID` (+ timeline "Payment received (JazzCash)"), delivery estimates from
  the payment date, `CommissionRecord` `PENDING` per order, ledger `PAYMENT_CAPTURE`, discount redemption, notification
  `NEW_ORDER` to each supplier (PAYMENTS sends the customer "Payment successful" and the invoice). A payment that is still
  being processed when the checkout expires is accepted if the stock can be reserved again; if not (or the checkout was
  cancelled) the money is booked as owed to the customer (`CUSTOMER_REFUNDS`), a full refund is requested and the orders
  become `REFUND_PENDING`. Duplicate / late payments for a checkout that is no longer payable are booked as "unapplied"
  by PAYMENTS before they reach this handler.
- **onFailed**: stock released (unless another attempt is still pending); the group stays `AWAITING_PAYMENT` until
  `expiresAt` so the customer can retry with another method.
- **onRefunded** (PAYMENTS `completeRefund` has already posted the `REFUND` ledger reversal and reduced the commission
  records): refunded orders → `REFUNDED` (matched by `Order.refundId`, a full refund of the payment, or an exact
  `REFUND_PENDING` order amount), stock released if not shipped, group `REFUNDED` / `PARTIALLY_REFUNDED`. When the refund
  belongs to specific orders of a multi-supplier checkout, COMMERCE moves the reversal onto exactly those suppliers
  (their commission records `REVERSED`, the others restored, plus an `ADJUSTMENT` ledger transaction for the difference -
  a no-op when PAYMENTS' own allocation is already exact). PAYMENTS notifies the customer (`REFUND_COMPLETED`) and payees.

**Commission & ledger (finance).** Commission is resolved per line at checkout with `finance/commission.ts`
(PRODUCT > SUPPLIER > SUBCATEGORY > CATEGORY > PROMOTION > DEFAULT 7%) on the line value incl. its own delivery charge;
the supplier area fee uses the supplier-level rate. `Order.commissionAmount` stores the exact amount and
`Order.commissionRateBps` the blended rate; `OrderItem.commissionRateBps` the per-line rate. Commission applies to the
order's gross value = items + delivery (like most marketplaces' referral fees). Discounts are platform-funded: suppliers
are paid on the gross value.
- Capture: Dr `GATEWAY_CLEARING` (amount paid) / Cr `SUPPLIER_PAYABLE` net per order (party = supplier user) /
  Cr `PLATFORM_COMMISSION_REVENUE` (Σ commission − discount; a debit if the discount is larger).
- Refund of an order (net effect): Cr `GATEWAY_CLEARING` (order total) / Dr `SUPPLIER_PAYABLE` net of that order's
  supplier / Dr `PLATFORM_COMMISSION_REVENUE` (its commission − its discount) - posted by PAYMENTS (`REFUND`) and, for
  order-specific refunds of multi-supplier checkouts, corrected by COMMERCE (`ADJUSTMENT`).
- CommissionRecord: `PENDING` at payment, `EARNED` at completion (customer confirmation or auto-complete), `REVERSED` on refund.

---------------------------------------------------------------------------------------------------------

## 8. Supplier app (`/api/v1/supplier/**`)

All endpoints except `/register` need the `SUPPLIER` role and a supplier profile; otherwise `403 FORBIDDEN` (no role)
or `403 SUPPLIER_PROFILE_REQUIRED` (role but no store → send the user to `/onboarding/supplier`).

### 8.1 `POST /api/v1/supplier/register` - auth + verified phone (10/hour)
Body:
```ts
{ businessName: string (2-120); description: string (10-2000); cityId: uuid /* ACTIVE or COMING_SOON city */;
  addressLine: string (5-300); businessPhone: string /* PK mobile, any format → E.164 */;
  logoMediaId?: uuid /* STORE_LOGO you uploaded */; bannerMediaId?: uuid /* STORE_BANNER you uploaded */;
  categoryIds?: uuid[] /* ≤ 8 active categories */ }
```
Creates the store (`verificationStatus: NOT_SUBMITTED`, unique `slug` from the name), adds the `SUPPLIER` role and sets
`activeRole: SUPPLIER`. → `201 { supplier: SupplierStoreDTO; user: MeDTO }` - store `user` in the auth store
(`setUser`) and route to `/supplier/dashboard`. Errors: `403 PHONE_VERIFICATION_REQUIRED`, `400` (fields; a logo/banner
not owned or of another kind → `fields.logoMediaId` "This photo cannot be used…"), `409` already has a store.

### 8.2 Own store
```ts
type PayoutDTO = { configured: boolean; accountTitle: string | null; bankName: string | null;
                   ibanMasked: string | null /* "PK36 **** **** **** 6702" */; bankCode: string | null /* "SCBL" */ };
type SupplierStoreDTO = {
  id: string; businessName: string; slug: string; description: string | null;
  logo: MediaDTO | null; banner: MediaDTO | null;
  cityId: string; city: { id: string; name: string; slug: string } | null; addressLine: string | null;
  businessPhone: string | null /* E.164 */;
  categoryIds: string[]; categories: CatalogRefDTO[];
  verificationStatus: 'NOT_SUBMITTED' | 'PENDING' | 'APPROVED' | 'REJECTED'; verifiedAt: string | null;
  ratingAvg: number; ratingCount: number; featuredUntil: string | null; isDemo: boolean;
  payout: PayoutDTO; deliveryAreaCount: number;
  productCounts: { total: number; draft: number; pendingReview: number; active: number; inactive: number; rejected: number; archived: number };
  route: string /* "/store/<id>" public storefront */; createdAt: string; updatedAt: string;
};
```
- `GET /api/v1/supplier/me` → `SupplierStoreDTO`.
- `PATCH /api/v1/supplier/me` - any of `{ businessName?, slug? (3-60, a-z 0-9 and single dashes), description?, cityId?,
  addressLine?, businessPhone?, logoMediaId?: uuid | null (null removes), bannerMediaId?: uuid | null, categoryIds? }`
  → `SupplierStoreDTO`. `409 CONFLICT` slug taken (`fields.slug`); `409 VERIFIED_FIELD_LOCKED` when changing the business
  name while verification is PENDING or APPROVED (contact support). Audited.

### 8.3 Delivery areas
```ts
type DeliveryAreaDTO = { id: string; cityId: string; cityName: string; areaId: string | null /* null = whole city */;
                         areaName: string | null; deliveryFee: number; minOrderAmount: number | null; etaDays: number };
```
- `GET /api/v1/supplier/me/delivery-areas` → `{ items: DeliveryAreaDTO[] }`.
- `PUT /api/v1/supplier/me/delivery-areas` - body `{ areas: Array<{ cityId: uuid; areaId?: uuid | null; deliveryFee: int 0-100000;
  minOrderAmount?: int ≥ 1 | null; etaDays: int 0-30 }> /* ≤ 200 */ }` **replaces** the list → `{ items }`.
  Cities must be **ACTIVE** (`fields["areas.0.cityId"]`: "Poday Wala does not operate in Lahore yet…"), areas must belong
  to their city, a city/area pair may appear once. An empty list = delivers nowhere (products cannot be ordered).
  An area row overrides the whole-city row for that area (e.g. whole Islamabad Rs 500, F-7 Rs 300).

### 8.4 Business verification
```ts
type VerificationSubmissionDTO = {
  id: string; status: VerificationStatus; cnicNumberMasked: string /* "*****-***4567-1" */;
  businessRegistrationNo: string | null; ntn: string | null; notes: string | null;
  documents: Array<{ id: string; type: VerificationDocType; media: MediaDTO /* short-lived signed URL */ }>;
  rejectionReason: string | null; reviewedAt: string | null; createdAt: string;
};
```
- `GET /api/v1/supplier/me/verification` → `{ verificationStatus, verifiedAt: string | null, latest: VerificationSubmissionDTO | null }`.
- `POST /api/v1/supplier/me/verification` (10/hour) - body `{ cnicNumber: "35202-1234567-1" | "3520212345671";
  businessRegistrationNo?: string (≤ 50); ntn?: "1234567-8" | 13 digits; notes?: string (≤ 1000);
  documents: Array<{ type: 'CNIC_FRONT' | 'CNIC_BACK' | 'BUSINESS_REGISTRATION' | 'NTN_CERTIFICATE' | 'UTILITY_BILL' | 'TRADE_LICENSE' | 'OTHER'; mediaId: uuid }> (2-10) }`.
  Upload documents first with `POST /api/v1/media` `kind=VERIFICATION_DOC` (always private). CNIC front **and** back are
  required. The CNIC is stored encrypted (AES-256-GCM) and only ever returned masked. Store → `PENDING`; admins with the
  VERIFICATION permission are notified. → `201 VerificationSubmissionDTO`. `409` while PENDING or when APPROVED.
  Approval / rejection is done by admins (ADMIN slice); only APPROVED stores can sell.

### 8.5 Payout details
- `GET /api/v1/supplier/me/payout` → `PayoutDTO` (IBAN masked, never returned in full).
- `PUT /api/v1/supplier/me/payout` (10/hour) - body `{ accountTitle: string (3-100); bankName: string (2-100); iban: string }`.
  The IBAN must be a Pakistani IBAN: `PK` + 2 check digits + 4-letter bank code + 16 letters/digits (24 characters; spaces
  and dashes ignored) **with a valid ISO 13616 checksum** (catches typos) - `400 fields.iban`. Stored encrypted with
  `FIELD_ENCRYPTION_KEY`; audited with the masked IBAN; the user gets a security notification `PAYOUT_DETAILS_CHANGED`.
  Payouts are bank transfers recorded by Poday Wala finance (see statements) - never promise automatic payouts.

### 8.6 Products
Status rules (what a supplier may request; `DRAFT`, `PENDING_REVIEW`, `REJECTED` are set by the system / admins):

| From | Allowed requests |
|---|---|
| `DRAFT` (new products) | `ACTIVE`*, `INACTIVE`, `ARCHIVED` |
| `PENDING_REVIEW` | `INACTIVE` (withdraw), `ARCHIVED` |
| `ACTIVE` | `INACTIVE`, `ARCHIVED` |
| `INACTIVE` | `ACTIVE`*, `ARCHIVED` |
| `REJECTED` | `ACTIVE`* (goes to `PENDING_REVIEW`), `ARCHIVED` |
| `ARCHIVED` | `INACTIVE` (restore) |

\* `ACTIVE` needs at least one photo, an active category, submitted business verification (not NOT_SUBMITTED /
REJECTED) and room in the plan's live-product limit (Basic plan: 25). It results in `ACTIVE` when the store is APPROVED;
`PENDING_REVIEW` when the store's verification is still PENDING, or when an admin had rejected the product (re-check).
`activation` on every product explains this up front. Requesting the current status is a no-op.

```ts
type ActivationDTO = { canRequestActive: boolean; resultingStatus: 'ACTIVE' | 'PENDING_REVIEW' | null; problems: string[] };
type SupplierProductDTO = {
  id: string; name: string; slug: string; description: string | null; specs: Array<{ key: string; value: string }>;
  category: CatalogRefDTO; subcategory: (CatalogRefDTO & { parent: CatalogRefDTO | null /* its section, for sub-sections */ }) | null; unit: UnitDTO;
  colorOptions: Array<{ name: string; hex: string }>;  // [] = no colour choice
  price: number; compareAtPrice: number | null; discountPercent: number | null;   // with sizes: of the cheapest size
  hasVariants: boolean;
  variants: Array<Omit<ProductVariantDTO, 'maxPurchasable'> & { stockQuantity: number; active: boolean }>; // all sizes, active first
  minOrderQty: number; stepQty: number; maxOrderQty: number | null; quantity: QuantityRulesDTO;
  stockQuantity: number; trackInventory: boolean; stockStatus: 'IN_STOCK' | 'LOW_STOCK' | 'OUT_OF_STOCK';
  status: ProductStatus; rejectionReason: string | null;
  deliveryChargeType: 'SUPPLIER_AREA_FEE' | 'FREE' | 'FIXED_PER_LINE' | 'PER_UNIT'; deliveryCharge: number; deliveryChargeLabel: string;
  leadTimeDays: number; images: ProductImageDTO[];
  ratingAvg: number; ratingCount: number; soldCount: number; isFeatured: boolean; featuredUntil: string | null; isDemo: boolean;
  activation: ActivationDTO; route: string /* customer page */; createdAt: string; updatedAt: string;
};
```

- `GET /api/v1/supplier/products?status=&q=&lowStock=&sort=&page=&pageSize=` → `Paginated<SupplierProductDTO>`.
  `status` = comma-separated ProductStatus list (default: everything except ARCHIVED); `q` = name search;
  `lowStock=true` = tracked products with fewer than 3 minimum orders in stock; `sort` = `recent` (default) | `name` |
  `price_asc` | `price_desc` | `stock_asc`.
- `POST /api/v1/supplier/products` → `201 SupplierProductDTO` (status `DRAFT`). Body:
  ```ts
  { name: string (3-150); description?: string (≤ 5000); categoryId: uuid;
    subcategoryId?: uuid | null /* of that category, PRODUCT or BOTH - a section or (Plants) a sub-section, e.g. Flowering › Roses */;
    unitId: uuid /* GET /api/v1/catalog/units */; price: int ≥ 1; compareAtPrice?: int | null /* must be > price */;
    minOrderQty?: number = 1; stepQty?: number = 1; maxOrderQty?: number | null /* ≥ min */;
    stockQuantity?: number = 0 /* opening stock → RESTOCK movement */; trackInventory?: boolean = true;
    deliveryChargeType?: 'SUPPLIER_AREA_FEE' (default) | 'FREE' | 'FIXED_PER_LINE' | 'PER_UNIT';
    deliveryCharge?: int /* required ≥ 1 for FIXED_PER_LINE / PER_UNIT, ignored otherwise */;
    leadTimeDays?: int 0-60 = 0; specs?: Array<{ key: string (≤ 60); value: string (≤ 200) }> (≤ 30);
    images?: Array<{ mediaId: uuid /* PRODUCT_IMAGE you uploaded */; alt?: string }> (≤ 10, first = cover);
    variants?: Array<VariantInput> (≤ 10) /* sizes - when given, price may be omitted (it becomes the lowest size price) */;
    colorOptions?: Array<string | { name: string }> (≤ 12) /* palette names, any case, no duplicates; [] = none */ }
  type VariantInput = { id?: uuid /* update an existing size */; label: string (1-40) /* unique per product, ignoring case */;
    description?: string | null (≤ 200); price: int ≥ 1; compareAtPrice?: int | null /* > price */;
    stockQuantity?: number ≥ 0 /* opening stock of a NEW size (tracked products) → RESTOCK movement */; isDefault?: boolean /* ≤ 1 */ }
  ```
  Quantity fields must be whole numbers for COUNT / LOAD / PROJECT / TIME units and have ≤ 3 decimals otherwise.
- `GET /api/v1/supplier/products/:id` → `SupplierProductDTO` (another supplier's product → 404).
- `PATCH /api/v1/supplier/products/:id` - any create field except `stockQuantity` (`description`, `subcategoryId`,
  `compareAtPrice`, `maxOrderQty` accept `null`); `images` **replaces** the photo list (a live product must keep ≥ 1);
  renaming regenerates the slug. Price changes are written to the audit log (`product.price.update`). `409` for archived
  products (restore first). `variants` **replaces the size list**: sizes are matched by `id` (must be this product's -
  else 400 "One of these sizes does not belong to this product.") or by label; sizes left out are **deactivated**
  (past orders keep their snapshot); `[]` stops selling in sizes; omit `variants` to keep them. While a product has
  sizes, `price` / `compareAtPrice` sent here are ignored (derived from the sizes). Switching a stocked product to sizes
  records an `ADJUSTMENT` ("Stock is now kept per size") - give each size its stock. Only the owning supplier can edit
  sizes (another supplier's product → 404). `colorOptions` **replaces the colour list** (`[]` removes all colours; omit
  to keep them). Invalid colours → `400` with `details.fields["colorOptions.<i>"]` ('"Turquoise" is not one of our
  colours. Choose from: …' / "Pink is listed twice.") or "Add at most 12 colours.".
- `POST /api/v1/supplier/products/:id/status` - body `{ status: 'ACTIVE' | 'INACTIVE' | 'ARCHIVED' }` → `SupplierProductDTO`.
  `409 INVALID_STATUS_TRANSITION` (`details.from`, `details.allowed`), `409 PRODUCT_NOT_READY` (`details.problems`).
- `POST /api/v1/supplier/products/:id/stock` - body `{ mode: 'set' | 'adjust'; variantId?: uuid /* required for products with sizes */; quantity: number; reason: string (3-200) }`
  → `{ movement: InventoryMovementDTO; product: SupplierProductDTO }`. `set` = absolute level (≥ 0), `adjust` = delta
  (≠ 0; positive is recorded as `RESTOCK`, negative / set as `ADJUSTMENT`); the result can never go below 0
  (`400 fields.quantity`). Serialised with checkout reservations (row lock).
- `GET /api/v1/supplier/products/:id/inventory?page=&pageSize=` → `Paginated<InventoryMovementDTO>` (newest first):
  `{ id, productId, variantId /* size, or null */, delta, balanceAfter, reason: 'RESTOCK' | 'ADJUSTMENT' | 'ORDER_RESERVED' | 'ORDER_RELEASED', note, refType, refId, createdAt }`.

Photos: upload with `POST /api/v1/media` (`kind=PRODUCT_IMAGE`), then pass the ids. Stock photos from the app's
photo manifest must never be used as product photos.

### 8.7 Supplier orders (only paid orders are visible)
```ts
type SupplierOrderSummaryDTO = {
  id: string; ref: string; status: OrderStatus; customerName: string; cityName: string; areaName: string | null;
  itemCount: number; items: OrderItemDTO[]; subtotal: number; deliveryFee: number;
  gross: number /* items + delivery: your earnings base */; net: number /* gross − commission */;
  estimatedDeliveryDate: string | null; paidAt: string | null; createdAt: string;
  nextStatuses: OrderStatus[];        // buttons to show, e.g. ["CONFIRMED", "CANCELLED"]
  route: string /* /supplier/order/<id> */;
};
type SupplierOrderDetailDTO = SupplierOrderSummaryDTO & {
  customer: { name: string; phone: string /* E.164 - for delivery coordination */ };
  deliveryAddress: AddressSnapshotDTO; customerNotes: string | null;
  discount: number /* platform-funded, does not reduce your earnings */; total: number /* customer paid */;
  earnings: { gross: number; commissionRateBps: number; commission: number; net: number; status: 'PENDING' | 'EARNED' | 'REVERSED' | null };
  supplierNote: string | null; cancelledReason: string | null;
  confirmedAt: string | null; deliveredAt: string | null; completedAt: string | null; cancelledAt: string | null;
  autoCompleteAt: string | null; refund: CustomerOrderDetailDTO['refund']; timeline: TimelineEventDTO[];
};
```
- `GET /api/v1/supplier/orders?status=&q=&page=&pageSize=` → `Paginated<SupplierOrderSummaryDTO> & { counts: { new, inProgress,
  delivered, completed, cancelled } }` (newest payment first). `status` = comma-separated list; `q` = order ref search.
  Suggested tabs: New `PAID` · In progress `CONFIRMED,PROCESSING,OUT_FOR_DELIVERY` · Delivered `DELIVERED` · Completed `COMPLETED` ·
  Cancelled `CANCELLED,REFUND_PENDING,REFUNDED`.
- `GET /api/v1/supplier/orders/:id` → `SupplierOrderDetailDTO` (another supplier's or an unpaid order → 404).
- `POST /api/v1/supplier/orders/:id/status` - body `{ status: 'CONFIRMED' | 'PROCESSING' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED';
  note?: string (≤ 500; required ≥ 5 chars for CANCELLED - shown to the customer); estimatedDeliveryDate?: 'YYYY-MM-DD' (today or later) }`
  → `SupplierOrderDetailDTO`. Strict map: `PAID → CONFIRMED → PROCESSING → OUT_FOR_DELIVERY → DELIVERED`; `CANCELLED` only from
  `PAID`/`CONFIRMED`/`PROCESSING` → order `REFUND_PENDING`, stock released, full refund requested. The customer is notified on
  every change. `409 INVALID_STATUS_TRANSITION` (`details.from/to/allowed`), `409 CONFLICT` if it changed meanwhile.

### 8.8 Reports
- `GET /api/v1/supplier/dashboard` →
  ```ts
  { supplierId; businessName; verificationStatus;
    ordersToday: number /* paid today, Asia/Karachi */; pendingOrders: number /* PAID, to confirm */; inProgressOrders: number;
    revenue: { today: Money; last7Days: Money; last30Days: Money };     // Money = { orders, gross, commission, net }
    lowStockProducts: { count: number; items: Array<{ id; name; stockQuantity; minOrderQty; unitShortLabel; status; outOfStock: boolean }> /* ≤ 5 */ };
    ratingAvg; ratingCount;
    plan: { code: string | null; name; priceMonthly; status: 'ACTIVE' | 'PAST_DUE' | 'FREE'; currentPeriodEnd: string | null;
            features: string[]; benefits: object; maxActiveProducts: number | null };
    productCounts: {...}; setup: { hasLogo; hasDeliveryAreas; hasPayoutDetails; verificationSubmitted; hasLiveProduct };
    generatedAt: string }
  ```
  Money comes from commission records (gross = items + delivery, excludes refunded orders). Show `setup` as a checklist.
- `GET /api/v1/supplier/sales?from=&to=&groupBy=day|month` - `from`/`to` = `YYYY-MM-DD` (Asia/Karachi, inclusive) or ISO
  date-times; defaults: last 30 days (day) / last 12 months (month); max 366 day buckets / 60 months →
  `{ groupBy, from, to, points: Array<{ period: "2026-11-21" | "2026-11"; startsAt; orders; gross; commission; net }> /* every bucket, zero-filled */,
     summary: { orders; gross; commission; net; refundedOrders; refundedGross } }`.
- `GET /api/v1/supplier/statements?status=PENDING|EARNED|REVERSED&page=&pageSize=` →
  ```ts
  { summary: { pending: Money /* paid, not completed */; earnedUnsettled: Money /* completed, not in a settlement */;
               settled: Money; reversed: Money; paidOut: number /* PAID settlements */ };
    settlements: Array<{ id; ref; periodStart; periodEnd; grossAmount; commissionAmount; refundAdjustments; netPayable;
                         status: 'DRAFT' | 'APPROVED' | 'PAID' | 'ON_HOLD'; payoutReference; paidAt; createdAt }>;   // latest 24
    commissions: Paginated<{ id; order: { id; ref } | null; grossAmount; rateBps; commissionAmount; netAmount;
                             status: 'PENDING' | 'EARNED' | 'REVERSED'; earnedAt; reversedAt;
                             settlement: { id; ref; status } | null; createdAt }> }
  ```

---------------------------------------------------------------------------------------------------------

## 9. Notifications (category ORDERS unless noted; `data.route` is the deep link)

| type | to | when |
|---|---|---|
| `NEW_ORDER` | supplier | payment verified - "Order PW-ORD-…: Bougainvillea · Medium · Pink × 2 - Rs 3,500. Please confirm it." (`/supplier/order/<id>`). The customer gets PAYMENTS' `PAYMENT_SUCCEEDED`. |
| `ORDER_CONFIRMED` · `ORDER_PROCESSING` · `ORDER_OUT_FOR_DELIVERY` · `ORDER_DELIVERED` | customer | supplier status change |
| `ORDER_CANCELLED` | customer | supplier cancelled (refund requested) |
| `ORDER_CANCELLED_BY_CUSTOMER` | supplier | customer cancelled a paid order - do not dispatch |
| `ORDER_COMPLETED` | supplier | customer confirmed / auto-completed |
| `ORDER_EXPIRED` | customer | unpaid checkout expired |
| `ORDER_REFUND_PENDING` | customer | late payment could not be fulfilled - refund requested |
| `DUPLICATE_PAYMENT_REFUND` | customer (PAYMENTS) | second payment for a paid checkout reached the handler (fallback) |
| (PAYMENTS) `REFUND_REQUESTED` · `REFUND_COMPLETED` · `REFUND_ISSUED` | finance · customer · payees | refund lifecycle |
| `PAYOUT_DETAILS_CHANGED` | supplier (ACCOUNT) | payout IBAN changed |
| `VERIFICATION_SUBMITTED` | admins with VERIFICATION (ACCOUNT) | supplier submitted documents (`/admin/verifications`) |
| `REFUND_NEEDED` | admins with FINANCE / ORDERS (PAYMENTS) | the automatic refund request failed - process it manually (`/admin/refunds`) |

## 10. Error codes used here

| Code | HTTP | Where |
|---|---|---|
| `VALIDATION_ERROR` | 400 | any body/query/params (`details.fields`), quantity rules (`details.reason`) |
| `CITY_NOT_SERVED` | 400 | checkout / preview with an address outside ACTIVE cities |
| `UNAUTHORIZED` | 401 | missing / invalid token |
| `FORBIDDEN` | 403 | supplier endpoints without the SUPPLIER role |
| `PHONE_VERIFICATION_REQUIRED` | 403 | supplier register, checkout |
| `SUPPLIER_PROFILE_REQUIRED` | 403 | supplier endpoints before `/register` |
| `OWN_PRODUCT` | 403 | adding your own product to the cart |
| `NOT_FOUND` | 404 | unknown / not yours / not purchasable (`details.reason: OUT_OF_STOCK` on product detail) |
| `CONFLICT` | 409 | duplicates (store exists, slug taken), state changed meanwhile |
| `VERIFIED_FIELD_LOCKED` | 409 | renaming a verified store |
| `INVALID_STATUS_TRANSITION` | 409 | product / supplier order status not allowed from the current one |
| `PRODUCT_NOT_READY` | 409 | going live without photo / verification / plan room (`details.problems`) |
| `PRODUCT_UNAVAILABLE` | 409 | cart add/update of a non-purchasable product |
| `OUT_OF_STOCK` | 409 | cart quantity above stock, checkout reservation lost, retry after stock was sold |
| `CART_FULL` · `CART_EMPTY` · `NOTHING_TO_CHECKOUT` | 409 | cart / checkout |
| `CHECKOUT_CHANGED` | 409 | `expectedTotal` differs (`details.total`) |
| `DISCOUNT_INVALID` | 409 | checkout with a discount code that is not valid (any more) |
| `TOO_MANY_UNPAID_ORDERS` | 409 | more than `orders.maxUnpaidCheckouts` unpaid checkouts |
| `IDEMPOTENCY_KEY_REUSED` · `IDEMPOTENCY_IN_PROGRESS` | 409 | checkout with a reused key |
| `PAYMENT_IN_PROGRESS` | 409 | cancelling an unpaid checkout while a payment attempt is pending |
| `ORDER_NOT_CANCELLABLE` · `ORDER_NOT_DELIVERED` | 409 | customer cancel / confirm-received |
| `ALREADY_PAID` · `ORDER_CANCELLED` · `CHECKOUT_EXPIRED` | 409 | ORDER payable resolution (via PAYMENTS endpoints) |
| `RATE_LIMITED` | 429 | register / verification / payout 10 per hour, cart writes 120/min, checkout 20/min |

## 11. Jobs and settings

| Job | Every | Does |
|---|---|---|
| `orders.expireUnpaid` | 1 min | unpaid checkouts past `expiresAt` → `EXPIRED` (orders `CANCELLED`, stock released, customer notified). Skips checkouts with a payment still `PENDING`/`PROCESSING` (at most `payments.expiryMinutes` + 30 min). Deletes expired checkout idempotency records. |
| `orders.autoComplete` | 15 min | `DELIVERED` orders older than `orders.autoCompleteDays` → `COMPLETED`, commission `EARNED`, supplier notified. |

Settings (AppSetting, admin-editable): `orders.paymentWindowMinutes` (30), `orders.autoCompleteDays` (3, 1-30),
`orders.maxUnpaidCheckouts` (3), `commission.defaultProductBps` (700), `payments.expiryMinutes` (read).
No environment variables are added by this slice.

## 12. Frontend checklist (COMMERCE screens)

- `product/[id]`: `GET /products/:id` (+ `?cityId` from the chosen city); stepper from `quantity`; "Add to cart" →
  `POST /cart/items`; show `delivery.message`, `deliveryCharge.label`, "Sample"/"Sponsored"/"Verified" labels; 404 →
  "This product is not available" ("Out of stock" when `details.reason === "OUT_OF_STOCK"`); `similar` with ProductCard.
- `cart`: `GET /cart?addressId=`; group by `groups`; show `issues` (ERROR lines greyed, with the message); edit with
  PATCH/DELETE; invalidate the cart query after every mutation (responses already contain the new cart).
- `checkout`: pick an address (`/account/address?returnTo=/checkout` to add one) → `POST /orders/checkout/preview`; if
  `requiresPhoneVerification` route to `/onboarding/verify-phone?returnTo=/checkout`; "Place order" →
  `POST /orders/checkout` with `idempotencyKey: true` and `expectedTotal: preview.totals.total` → `/pay?purpose=ORDER&referenceId=…&returnTo=…`.
  On success invalidate cart and orders queries.
- `orders`, `order/[id]`: `GET /orders`, `GET /orders/groups/:id` (for `?groupId=`), `GET /orders/:id`; actions from `actions`.
- `onboarding/supplier`: `POST /supplier/register` (after phone verification).
- `supplier/**`: dashboard, products (+ `product/[id]` editor, stock sheet, status buttons from `activation`/allowed map),
  orders (+ `order/[id]` with `nextStatuses` buttons), sales (`groupBy`), statements, store, delivery-areas, verification, payout.
