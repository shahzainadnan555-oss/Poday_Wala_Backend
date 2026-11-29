# Catalog & Discovery API (slice CATALOG)

Owner: CATALOG backend. Modules: `src/modules/locations`, `src/modules/catalog`, `src/modules/reviews`.
Contract: `docs/ARCHITECTURE.md` (§2 hard rules, §3 conventions). Tests: `tests/catalog`, `tests/locations`, `tests/reviews`.

| Group | Endpoints |
|---|---|
| Locations | `GET /api/v1/locations/provinces` · `GET /api/v1/locations/cities` · `GET /api/v1/locations/cities/:idOrSlug` · `GET /api/v1/locations/cities/:idOrSlug/areas` |
| Catalog reference | `GET /api/v1/catalog/categories` · `GET /api/v1/catalog/categories/:slugOrId` · `GET /api/v1/catalog/subcategories` · `GET /api/v1/catalog/services` · `GET /api/v1/catalog/services/:idOrSlug` · `GET /api/v1/catalog/units` · `GET /api/v1/catalog/colors` |
| Products | `GET /api/v1/catalog/products` |
| ~~Professionals / Suppliers~~ | **Removed** (single-vendor): `/catalog/professionals*` and `/catalog/suppliers*` answer 404. |
| Home & search | `GET /api/v1/home` · `GET /api/v1/search` |
| Reviews | `GET /api/v1/reviews` · `GET /api/v1/reviews/eligibility` · `GET /api/v1/reviews/:id` · `POST /api/v1/reviews` · `POST /api/v1/reviews/:id/response` · `POST /api/v1/reviews/:id/report` |

Product DETAIL (`/product/<id>`), cart and checkout are COMMERCE endpoints and are not part of this document.

---------------------------------------------------------------------------------------------------------

## 0. Single-vendor contract (WS1, 2026-11-24) - authoritative; wins over anything below

Poday Wala is the only seller and service provider (docs/SINGLE_VENDOR_PLAN.md §3.4). Final shapes WS3 builds against:

- **Removed:** `GET /catalog/professionals`, `/catalog/professionals/:id`, `/catalog/suppliers`, `/catalog/suppliers/:idOrSlug`,
  every sponsored placement (sponsored listing rows are ignored), the `supplierId` filter of `/catalog/products` (ignored if sent),
  `CategoryDTO.counts.professionals`, `ServiceDTO.professionalCount`, `CategoryDetailDTO.topProfessionals/topSuppliers`,
  `ServiceDetailDTO.professionals/professionalsTotal`, home `featuredProfessionals/featuredSuppliers`, search `professionals/suppliers`.
- `ProductCardDTO.isSponsored` is kept one release and is **always false**; `ProductCardDTO.supplier` stays (always the house store) - do not render it.
- **ServiceDTO.price** (every service in `/catalog/services`, `/catalog/services/:id`, `/catalog/categories/:id`, home, search):
  ```ts
  price: { rate: number; unitLabel: string; minCharge: number | null; cityScoped: boolean; label: 'INDICATIVE' } | null
  ```
  From active `RateCard`s with this `serviceId`: the city card when `cityId` is given (`cityScoped: true`), else the all-cities card,
  else `null` → show "Price on quotation". Several cards at one scope → the lowest rate ("From Rs X per sq ft · indicative").
- `GET /catalog/services/:idOrSlug` → `{ service: ServiceDTO }`.
- `GET /catalog/categories/:slugOrId` → `{ category, services, featuredProducts }`.
- `GET /api/v1/home` → `{ city, banners, categories, popularServices, recommendedProducts, plantSections, reviews, ai }`:
  `banners[].isSponsored` always false; `popularServices` (≤ 8) = most requested in projects over 90 days, then catalogue order,
  each with `price`; `plantSections: SubcategoryDTO[]` (≤ 12) = level-2 sections of `plants-soft-landscaping` with
  `counts.products > 0` (and `imageKey`, `children`); `recommendedProducts` = featured → best-selling → best-rated → newest;
  `reviews` (≤ 6) = recent PUBLISHED 4-5★ product reviews and Poday Wala service reviews.
- `GET /api/v1/search` → exactly `{ query, categories, services, products }`.
- **Reviews** (`/api/v1/reviews`):
  - `GET /?targetType=PRODUCT&targetId=<productId>` or `GET /?targetType=SERVICE[&serviceId=<serviceId>]` (+ `rating`, `withPhotos`,
    `sort`, `page`, `pageSize`). Any other `targetType` → 400. `SERVICE` = reviews of Poday Wala's service (internally targetType
    PROFESSIONAL + the house team); `serviceId` narrows to jobs that included that service (summary narrows too).
  - `ReviewDTO.target = { type: 'PRODUCT' | 'SERVICE'; id: string; name: string; services: string[] }` - SERVICE: `name: "Poday Wala"`,
    `services` = the project's service names. `ReviewDTO.targetType` is the raw internal value (PRODUCT / PROFESSIONAL). Show service
    reviews as "Review of Poday Wala service".
  - `ReviewDTO.response = { body, respondedAt, authorName: "Poday Wala" } | null`.
  - `GET /eligibility?bookingId=` → one target `{ targetType: 'SERVICE', name: 'Poday Wala', targetId: <house team id> }`;
    `?orderId=` → PRODUCT targets only (no SUPPLIER).
  - `POST /` body `targetType`: `SERVICE` with `bookingId` (`PROFESSIONAL` accepted as a legacy alias) or `PRODUCT` + `productId` with
    `orderId`. `SUPPLIER` → 400. New reviews notify CATALOG staff (route `/admin/reviews`).
  - `POST /:id/response`: only staff with `CATALOG` (or SUPER_ADMIN) → 200, shown as "Poday Wala"; anyone else 403; once (409).
  - `GET /:id` returns only product reviews and Poday Wala service reviews (legacy store reviews → 404).
- `GET /api/v1/meta/config` adds `business: { name: 'Poday Wala', supportPhone, supportEmail, whatsapp, address }` (settings
  `support.*` / `business.*`; empty → null), `house: { storeId, teamProfileId } | null` (to filter reviews; never show as third
  parties) and `services: { quoteTargetHours }`.

---------------------------------------------------------------------------------------------------------

## 1. Conventions used by every endpoint here

- **Auth.** Everything is public except: `GET /home` (optional auth - a bearer token adds `ai.introAvailable`) and
  the review endpoints marked *auth*. Send `Authorization: Bearer <accessToken>`. On `GET /home` and the *auth*
  endpoints a present-but-invalid/expired token is **401** (the app's client refreshes and retries); the other public
  endpoints ignore the header.
- **Errors.** `{ "error": { "code", "message", "details?" } }`; `message` is safe to show. Validation errors are
  `400 VALIDATION_ERROR` with `details.fields` (`{ "maxPrice": "Max price must be at least the min price." }`).
  Codes used here: `VALIDATION_ERROR` 400, `UNAUTHORIZED` 401, `FORBIDDEN` 403, `NOT_FOUND` 404, `CONFLICT` 409,
  `RATE_LIMITED` 429 (`details.retryAfterSeconds`, `Retry-After` header).
- **Pagination.** Lists return `{ items, page, pageSize, total, hasMore }`. Query `page` (1-based, default 1) and
  `pageSize` (max 100). Default `pageSize` is **20**, except small reference lists (provinces, cities, areas,
  units, categories, subcategories) where it is **100** so one call fills a picker.
- **Unknown query keys are ignored.** Optional parameters sent empty (`?q=&sort=&inStock=&cityId=`) count as "not
  given"; `page` / `pageSize` must be integers when present. Query booleans accept `true`/`false` (also `1`/`0`, `yes`/`no`).
- **Money** = whole PKR integers (`price: 1200` → show "Rs 1,200"). Ratings are numbers with one decimal (`4.3`).
- **IDs** are UUIDv7 strings. Endpoints marked `:idOrSlug` accept either the UUID or the slug.
- **Dates** are ISO-8601 UTC strings; show them in Asia/Karachi.
- **Location filter (`cityId`, `areaId`).** Optional on most lists. `cityId` must be a known city (else 400
  `fields.cityId`). `areaId` implies its city; if both are given the area must be in that city (else 400
  `fields.areaId`). Meaning per list:
  - products / suppliers: the supplier **delivers** there (a delivery area for the whole city, or for that area);
  - professionals: the professional **serves** there (service area for the whole city, or for that area);
  - counts in categories / services: the same rules.
- **Honesty flags (ARCHITECTURE.md §2 rule 6) - the app must render them:**
  - `isSponsored: true` → paid placement in **this** list → show a **"Sponsored"** label. Sponsored items are only
    ever placed first in lists where their placement applies (see §1.1) and always pass every list filter.
  - `isFeatured: true` → featured by Poday Wala (time-boxed `featuredUntil`, or a curated product) → "Featured".
  - `isDemo: true` → opt-in demo-seed data → show a **"Sample"** label (never appears in production).
  - `verified: true` → identity/business verified by Poday Wala (only verified profiles are public anyway).
  - `highlight` (home feed only) → why the item is in a featured section: `SPONSORED` | `FEATURED` | `TOP_RATED`.
- **Images.** URLs are ready to use (`imageUrl`, `avatarUrl`, `logoUrl`, ...); private uploads are never exposed.
  `imageKey` fields are keys of the frontend photo manifest (`src/constants/photos.ts`, e.g. `category.garden-maintenance`,
  `feature.lawn-grass`, `hero.patio`): generic licensed illustrations - **never present them as a professional's
  or supplier's own work**. Resolve with `getPhoto(imageKey)`; fall back to `categoryPhoto(category.slug)`.
- **Privacy.** Public DTOs never include phone numbers, emails, CNIC, payout/bank data, verification documents,
  addresses or user ids. Reviewers appear as **first name + area/city only**.

### 1.2 Three-level catalogue (Plants)

`Category` → **section** (level 2: a `Subcategory` with `parentId: null`) → **sub-section** (level 3: a `Subcategory`
whose `parentId` is its section, same category). Today only **Plants & Soft Landscaping** has level 3 (the tree in
`docs/plant-taxonomy.json`: Indoor, Flowering, Fruit, Vegetables, Herbs, Trees, Palms, Succulents & cacti, Climbers,
Hedges, Bonsai, Aquatic, Grass, Bulbs, Seeds - each with its sub-sections such as Flowering › Roses); all other categories
have sections only and behave exactly as before.
- Products sit on a sub-section (or on a section without sub-sections). **A section includes its sub-sections**
  everywhere: `products?subcategoryId=<section>` lists the products of all its sub-sections, `services?subcategoryId=`
  likewise, and every `counts.products` / `counts.services` of a section counts its sub-sections too.
- `CategoryDTO.subcategories` holds the **sections** (in display order; the plant sections first, then the category's
  other subcategories such as soil, pots and services), each with its sub-sections in `children`.
- `SubcategoryRefDTO.parent` gives the section of a sub-section, so a product card can show "Plants › Flowering plants › Roses".
- Superseded legacy plant sections (Outdoor / Decorative / Hanging plants, Shrubs, Herbs & vegetables) are kept but
  inactive (not listed) while no product or service uses them.
- The tree is applied idempotently by `prisma/seed-data/plant-taxonomy.ts` (reference seed for fresh installs, and
  `npm run db:seed:plants`). The plant importer's entry format (`PlantEntry`: `subcategory` = a section or sub-section
  slug, optional `sizes`, optional `colors`) is documented at the top of `prisma/seed-plants.ts`.

## 2. Shared DTOs

```ts
type CityStatus = 'ACTIVE' | 'COMING_SOON' | 'INACTIVE';
type CatalogKind = 'PRODUCT' | 'SERVICE' | 'BOTH';
type UnitDimension = 'COUNT' | 'AREA' | 'VOLUME' | 'WEIGHT' | 'LENGTH' | 'LOAD' | 'PROJECT' | 'TIME';
type PricingType = 'FIXED' | 'STARTING_FROM' | 'QUOTE_ONLY';
type ReviewTarget = 'PROFESSIONAL' | 'SUPPLIER' | 'PRODUCT';

type Paginated<T> = { items: T[]; page: number; pageSize: number; total: number; hasMore: boolean };

type CityRefDTO = { id: string; name: string; slug: string };
type AreaRefDTO = { id: string; name: string; slug: string };

type UnitDTO = { id: string; code: string /* PER_SQ_FT */; label: string /* "Per sq ft" */; shortLabel: string /* "sq ft" */; dimension: UnitDimension };

type CategoryRefDTO = { id: string; slug: string; name: string; shortName: string; icon: string | null /* lucide name */; imageKey: string | null };
type SubcategoryRefDTO = {
  id: string; slug: string; name: string; kind: CatalogKind;
  parentId: string | null;                                  // the section of a level-3 sub-section (null for a section)
  parent: { id: string; slug: string; name: string } | null; // for breadcrumbs ("Plants › Flowering plants › Roses")
};

type SubcategoryDTO = {
  id: string; categoryId: string; slug: string; name: string;
  kind: CatalogKind;            // PRODUCT = materials, SERVICE = work, BOTH
  description: string | null; sortOrder: number;
  imageKey: string | null;      // illustration (falls back to the category photo)
  icon: string | null;          // lucide icon name for section tiles (plant sections), else null
  parentId: string | null;      // null = level-2 section; set = level-3 sub-section of that section
  counts: { products: number /* purchasable, in the city if given - a section INCLUDES its sub-sections */;
            services: number /* active standard services, sections include sub-sections */ };
  children: SubcategoryDTO[];   // active sub-sections in order ([] for sub-sections, flat sections and in GET /subcategories)
};

type ProductColorDTO = { name: string /* palette name, e.g. "Pink" */; hex: string /* swatch "#E68FAC" */ };

type CategoryDTO = CategoryRefDTO & {
  description: string | null; sortOrder: number;
  counts: {
    subcategories: number;  // active level-2 sections (= subcategories.length)
    services: number;       // active standard services
    products: number;       // purchasable products (delivering to the city/area if given)
    professionals: number;  // verified professionals in the category (serving the city/area if given)
  };
  subcategories?: SubcategoryDTO[]; // level-2 sections with their `children`; omitted when compact=true and in the home feed
};

type ServiceDTO = {
  id: string; slug: string; name: string; description: string | null;
  imageKey: string | null;            // illustration, see §1
  imageUrl: string | null;            // the service's own photo (public media URL); null = show a neutral placeholder
  category: CategoryRefDTO; subcategory: SubcategoryRefDTO | null;
  defaultUnit: UnitDTO | null;        // how the work is usually priced (e.g. per sq ft)
  professionalCount: number;          // verified pros actively offering it (in the city/area if given)
};

type ProductCardDTO = {
  id: string; slug: string; name: string;
  image: { url: string; width: number; height: number; alt: string | null } | null; // first public supplier photo
  imageUrl: string | null;            // = image.url
  price: number;                      // supplier price, PKR per unit (a confirmed supplier price, not an estimate);
                                      // with sizes: the LOWEST active size price
  hasVariants: boolean;               // sold in sizes (Small / Medium / Large …) - the customer picks one on the product page
  priceIsFrom: boolean;               // sizes have different prices → show "From Rs <price>"
  variants: Array<{                   // active sizes in display order ([] without sizes) - COMMERCE ProductVariantDTO
    id: string; label: string; description: string | null; price: number;
    compareAtPrice: number | null; discountPercent: number | null;
    inStock: boolean;                 // orderable now (always true for made-to-order products)
    maxPurchasable: null;             // only filled on the product detail
    isDefault: boolean; sortOrder: number }>;
  colorOptions: ProductColorDTO[];    // colours the customer must choose from on the product page ([] = none); the price
                                      // never depends on the colour - show e.g. "3 colours" on cards
  unit: UnitDTO; unitLabel: string;   // "Per sq ft"
  compareAtPrice: number | null;      // only when really higher than price
  discountPercent: number | null;     // rounded, only with compareAtPrice
  minOrderQty: number; stepQty: number; // quantities may be decimals for area/volume units
  ratingAvg: number; ratingCount: number; soldCount: number; leadTimeDays: number;
  supplier: { id: string; slug: string; name: string; verified: boolean; isDemo: boolean };
  category: CategoryRefDTO; subcategory: SubcategoryRefDTO | null;
  inStock: boolean;                   // ready stock >= minOrderQty (see 4.1)
  isSponsored: boolean; isFeatured: boolean; isDemo: boolean;
};

type ProfessionalOfferingDTO = {       // a professional's pricing PREFERENCE - not a quotation
  id: string;                         // ProfessionalService id
  service: { id: string; slug: string; name: string; categoryId: string };
  pricingType: PricingType;           // FIXED "Rs 150 / plant" · STARTING_FROM "From Rs 45 / sq ft" · QUOTE_ONLY "Price on quotation"
  price: number | null;               // null for QUOTE_ONLY
  unit: UnitDTO | null;               // null for QUOTE_ONLY
  description: string | null;
};

type ProfessionalCardDTO = {
  id: string; displayName: string; businessName: string | null; avatarUrl: string | null;
  city: CityRefDTO;                   // base city
  verified: boolean; ratingAvg: number; ratingCount: number; completedJobsCount: number;
  experienceYears: number; teamSize: number | null;
  acceptingWork: boolean;             // false → show "Not taking new work" (still listed)
  categories: CategoryRefDTO[];
  offering: ProfessionalOfferingDTO | null; // set when the list was filtered by serviceId
  isSponsored: boolean; isFeatured: boolean; isDemo: boolean;
  memberSince: string;                // ISO date the professional profile was created
};

type SupplierDeliveryDTO = {
  city: CityRefDTO; area: AreaRefDTO | null; wholeCity: boolean;
  deliveryFee: number;                // PKR charged by the supplier for this area
  minOrderAmount: number | null;      // PKR
  etaDays: number;
};

type SupplierCardDTO = {
  id: string; slug: string; name: string; logoUrl: string | null; bannerUrl: string | null;
  city: CityRefDTO; verified: boolean; ratingAvg: number; ratingCount: number;
  productCount: number;               // purchasable products
  delivery: SupplierDeliveryDTO | null; // cheapest matching delivery terms when cityId/areaId was given
  isSponsored: boolean; isFeatured: boolean; isDemo: boolean; memberSince: string;
};

type RatingSummaryDTO = { ratingAvg: number; ratingCount: number; distribution: { '1': number; '2': number; '3': number; '4': number; '5': number } };

type ReviewDTO = {
  id: string; targetType: ReviewTarget; target: { id: string; name: string };
  rating: number /* 1-5 */; title: string | null; body: string | null;
  photos: { id: string; url: string; width: number; height: number }[]; // the author's own uploads only
  author: { firstName: string; areaName: string | null; cityName: string | null }; // privacy: no surname
  response: { body: string; respondedAt: string } | null;  // the owner's public reply
  isVerifiedPurchase: boolean;        // linked to a completed booking / delivered order
  isDemo: boolean; createdAt: string;
};
```

---------------------------------------------------------------------------------------------------------

## 3. Locations

All public, `Cache-Control: public, max-age=300`.

### GET /api/v1/locations/provinces
Query: `page`, `pageSize` (default 100).
Response `Paginated<ProvinceDTO>`, `ProvinceDTO = { id, name, code /* ICT PB SD KP BA GB AJK */, cityCount /* ACTIVE + COMING_SOON cities */ }`.
```json
{ "items": [ { "id": "01a1ff22-e1dd-…", "name": "Islamabad Capital Territory", "code": "ICT", "cityCount": 1 },
             { "id": "01a1ff22-e1df-…", "name": "Punjab", "code": "PB", "cityCount": 6 } ],
  "page": 1, "pageSize": 100, "total": 7, "hasMore": false }
```

### GET /api/v1/locations/cities
| Query | Type | Notes |
|---|---|---|
| `status` | CSV of `ACTIVE`,`COMING_SOON`,`INACTIVE` (case-insensitive) | default `ACTIVE,COMING_SOON` |
| `provinceId` | uuid | optional |
| `q` | string ≤ 80 | name contains (case-insensitive) |
| `page`, `pageSize` | int | default pageSize 100 |

Order: ACTIVE (pilot: Islamabad, Rawalpindi) first, then COMING_SOON, then INACTIVE; then admin sort order.
Response `Paginated<CityDTO>`:
```json
{ "items": [ { "id": "01a1ff22-e23a-75ed-a97d-c212eec1e86a", "name": "Islamabad", "slug": "islamabad", "status": "ACTIVE",
               "isPilot": true, "lat": 33.6844, "lng": 73.0479,
               "province": { "id": "01a1ff22-e1dd-…", "name": "Islamabad Capital Territory", "code": "ICT" }, "areaCount": 34 } ],
  "page": 1, "pageSize": 100, "total": 11, "hasMore": false }
```
Errors: 400 (bad status / ids).

### GET /api/v1/locations/cities/:idOrSlug
Response `CityDTO` (any status). Errors: 404 unknown city, 400 malformed id/slug.

### GET /api/v1/locations/cities/:idOrSlug/areas
Query: `q` (name contains), `page`, `pageSize` (default 100). Active areas only, in admin order.
Response `Paginated<AreaDTO>`, `AreaDTO = { id, cityId, name, slug, lat: number|null, lng: number|null }`.
```json
{ "items": [ { "id": "01a1ff22-e258-…", "cityId": "01a1ff22-e23a-…", "name": "E-7", "slug": "e-7", "lat": null, "lng": null } ],
  "page": 1, "pageSize": 100, "total": 34, "hasMore": false }
```
Errors: 404 unknown city. COMING_SOON cities currently have no areas (`total: 0`).

> The same cities + areas are also embedded in `GET /api/v1/meta/config` (FOUNDATION) for the app's startup.

---------------------------------------------------------------------------------------------------------

## 4. Catalog

### GET /api/v1/catalog/categories
The 8 main categories (active), in order, with live counts.

| Query | Type | Notes |
|---|---|---|
| `cityId`, `areaId` | uuid | counts only products delivered / professionals serving there |
| `compact` | `true`/`false` | `true` → no `subcategories` |
| `page`, `pageSize` | int | default pageSize 100 |

Response `Paginated<CategoryDTO>`:
```json
{ "items": [ {
    "id": "01a1ff22-e271-7679-9dcd-a2729f98efb9", "slug": "plants-soft-landscaping", "name": "Plants & Soft Landscaping",
    "shortName": "Plants", "icon": "sprout", "imageKey": "category.plants-soft-landscaping",
    "description": "Indoor and outdoor plants, trees, hedges, …", "sortOrder": 1,
    "counts": { "subcategories": 31, "services": 8, "products": 124, "professionals": 1 },
    "subcategories": [ { "id": "…", "categoryId": "…", "slug": "flowering-plants", "name": "Flowering plants", "kind": "PRODUCT",
                         "description": null, "sortOrder": 2, "imageKey": "feature.flowering-plants", "icon": "flower-2",
                         "parentId": null, "counts": { "products": 22, "services": 0 },
                         "children": [ { "slug": "roses", "name": "Roses", "parentId": "<flowering id>", "icon": null,
                                         "counts": { "products": 2, "services": 0 }, "children": [], "…": "…" }, "…" ] } ]
  } ], "page": 1, "pageSize": 100, "total": 8, "hasMore": false }
```
Errors: 400 unknown `cityId`/`areaId`.

### GET /api/v1/catalog/categories/:slugOrId
Category page. Query: `cityId`, `areaId` (optional).
```ts
type CategoryDetailDTO = {
  category: CategoryDTO;                 // with subcategories
  services: ServiceDTO[];                // all active services of the category, catalogue order
  featuredProducts: ProductCardDTO[];    // ≤ 10: CATEGORY_TOP sponsored (flagged) → featured → best-selling → best-rated → newest
  topProfessionals: ProfessionalCardDTO[]; // ≤ 6: CATEGORY_TOP sponsored (flagged) → best rated
  topSuppliers: SupplierCardDTO[];       // ≤ 6: CATEGORY_TOP sponsored (flagged) → best rated; only suppliers with purchasable products here
};
```
Example (illustrative - shows how a live CATEGORY_TOP listing appears; trimmed): `{ "category": { "slug": "pavers-hard-landscaping", …, "subcategories": [ … 15 ] }, "services": [ { "slug": "paver-installation", "imageKey": "feature.driveway-pavers", "professionalCount": 1, … } ], "featuredProducts": [ { "id": "…", "isSponsored": true, … }, { "id": "…", "isSponsored": false, … } ], "topProfessionals": [ … ], "topSuppliers": [ … ] }`
Errors: 404 unknown/inactive category, 400 bad location.
"See all" links: products → `GET /catalog/products?categoryId=`, professionals → `GET /catalog/professionals?categoryId=`.

### GET /api/v1/catalog/subcategories
| Query | Type | Notes |
|---|---|---|
| `categoryId` | uuid | optional |
| `parentId` | uuid | optional: only the sub-sections of this section |
| `topLevel` | `true`/`false` | `true` → only level-2 sections |
| `kind` | `PRODUCT` \| `SERVICE` \| `BOTH` | `PRODUCT` → PRODUCT+BOTH (can hold products), `SERVICE` → SERVICE+BOTH, `BOTH` → only BOTH |
| `cityId`, `areaId` | uuid | for `counts.products` |
| `page`, `pageSize` | int | default pageSize 100 |

Response `Paginated<SubcategoryDTO>` - a FLAT list of both levels (use `parentId` to nest; `children` is always `[]`
here; the categories endpoints return the tree), ordered by category then subcategory order. Section counts include
their sub-sections. Errors: 400.

### GET /api/v1/catalog/services
Standard service types professionals offer (Paver installation, Monthly garden maintenance, …).

| Query | Type | Notes |
|---|---|---|
| `categoryId`, `subcategoryId` | uuid | optional; a section's `subcategoryId` includes its sub-sections |
| `q` | string 2-100 | every word must match name / description / subcategory / category; ranked (name matches first, shorter names first) |
| `cityId`, `areaId` | uuid | for `professionalCount` |
| `page`, `pageSize` | int | default 20 |

Response `Paginated<ServiceDTO>`:
```json
{ "items": [ { "id": "01a1ff22-e29e-7338-af9d-2d3a817cbd4c", "slug": "paver-installation", "name": "Paver installation",
               "description": "Base preparation, sand bedding, laying and compacting pavers.", "imageKey": "feature.driveway-pavers",
               "category": { "id": "…", "slug": "pavers-hard-landscaping", "name": "Pavers & Hard Landscaping", "shortName": "Pavers", "icon": "brick-wall", "imageKey": "category.pavers-hard-landscaping" },
               "subcategory": { "id": "…", "slug": "paver-installation", "name": "Paver installation", "kind": "SERVICE" },
               "defaultUnit": { "id": "…", "code": "PER_SQ_FT", "label": "Per sq ft", "shortLabel": "sq ft", "dimension": "AREA" },
               "professionalCount": 1 } ],
  "page": 1, "pageSize": 20, "total": 55, "hasMore": true }
```

### GET /api/v1/catalog/services/:idOrSlug
Query: `cityId`, `areaId`.
```ts
type ServiceDetailDTO = {
  service: ServiceDTO;
  professionals: ProfessionalCardDTO[]; // ≤ 20 verified pros actively offering it (in the city/area), best rated first,
                                        // each with `offering` = their pricing preference for THIS service
  professionalsTotal: number;           // for "See all" → GET /catalog/professionals?serviceId=&cityId=
};
```
Show an offering honestly: `FIXED` → "Rs 1,200 per light fitting", `STARTING_FROM` → "From Rs 45 per sq ft",
`QUOTE_ONLY` → "Price on quotation". It is the professional's listed rate, **not** a quotation; the final price comes
from the professional's quotation (`/request/new?serviceId=&professionalId=`). No sponsored boosting on this page.
Errors: 404 unknown/inactive service, 400 bad location.

### GET /api/v1/catalog/units
Query `page`, `pageSize` (default 100). Response `Paginated<UnitDTO>` (14 seeded units, admin order). Cached 5 min.

### GET /api/v1/catalog/colors
The colour palette products can be sold in (names from `docs/plant-taxonomy.json` "colors"). Cached 5 min.
`{ "items": ProductColorDTO[] /* Red, Pink, White, Yellow, Orange, Purple, Lavender, Blue, Peach, Maroon, Magenta, Mixed,
Green, Variegated, Black - each with its swatch hex */, "maxPerProduct": 12 }`. Suppliers pick colours by name
(commerce.md); "Mixed" and "Variegated" are patterns - the app draws an icon on their swatch.

---------------------------------------------------------------------------------------------------------

## 4.1 Products (Poday Wala)

### GET /api/v1/catalog/products
Lists **purchasable** products only:
- status `ACTIVE`, category active;
- supplier verified (`APPROVED`) and the supplier's account `ACTIVE` (not suspended/deleted);
- stock rule: when the supplier tracks inventory, `stockQuantity >= minOrderQty` (products that do not track inventory
  are sourced/made to order and stay purchasable);
- with `cityId`/`areaId`: the supplier delivers there.

| Query | Type | Notes |
|---|---|---|
| `q` | string 2-100 | every word must match the name, description, subcategory (or its section) or category; LIKE wildcards are ignored |
| `categoryId`, `subcategoryId`, `supplierId` | uuid | a section's `subcategoryId` includes all its sub-sections (§1.2); `supplierId` = storefront list (never boosted) |
| `cityId`, `areaId` | uuid | delivery coverage |
| `minPrice`, `maxPrice` | int PKR | inclusive; `minPrice <= maxPrice`. Products with sizes are filtered / sorted by their lowest size price |
| `inStock` | `true`/`false` | `true` → only ready stock (`stockQuantity >= minOrderQty`), also for made-to-order products |
| `sort` | `relevance` (default) \| `price_asc` \| `price_desc` \| `rating` \| `newest` \| `popular` | see below |
| `page`, `pageSize` | int | default 20 |

Sorts: `relevance` with `q` = text rank (exact name > name starts with the phrase > name contains the phrase; then
per word: in the name, as a whole word / word start of the name, in the subcategory or its section, in the category, in the
description) then best-selling; `relevance` without `q` = featured, best-selling, best-rated, newest;
`rating` = average then count; `popular` = units sold. Sponsored products are placed first (§1.1).

Response `Paginated<ProductCardDTO>` (real example from the demo seed):
```json
{ "items": [ {
    "id": "01a1ff30-6174-72f1-a7a8-4ca26ecf9e95", "slug": "interlocking-paver-tuff-tile-60-mm-grey",
    "name": "Interlocking paver (tuff tile) 60 mm, grey",
    "image": { "url": "http://localhost:4000/media/a6d4…0f54.jpg", "width": 800, "height": 800, "alt": "Interlocking paver (tuff tile) 60 mm, grey (sample photo)" },
    "imageUrl": "http://localhost:4000/media/a6d4…0f54.jpg",
    "price": 85, "unit": { "id": "…", "code": "PER_SQ_FT", "label": "Per sq ft", "shortLabel": "sq ft", "dimension": "AREA" },
    "unitLabel": "Per sq ft", "compareAtPrice": null, "discountPercent": null, "minOrderQty": 100, "stepQty": 10,
    "ratingAvg": 4, "ratingCount": 1, "soldCount": 0, "leadTimeDays": 3,
    "supplier": { "id": "01a1ff30-5e6b-…", "slug": "sample-pindi-tuff-tiles", "name": "Sample - Pindi Tuff Tiles & Pavers", "verified": true, "isDemo": true },
    "category": { "id": "…", "slug": "pavers-hard-landscaping", "name": "Pavers & Hard Landscaping", "shortName": "Pavers", "icon": "brick-wall", "imageKey": "category.pavers-hard-landscaping" },
    "subcategory": { "id": "…", "slug": "interlocking-pavers", "name": "Interlocking pavers", "kind": "PRODUCT" },
    "inStock": true, "isSponsored": false, "isFeatured": false, "isDemo": true
  } ], "page": 1, "pageSize": 20, "total": 34, "hasMore": true }
```
UI: "Rs 85 / sq ft" ("From Rs 900 / plant" when `priceIsFrom`), "Min. 100 sq ft", "Sponsored"/"Sample" labels; `image: null` → neutral placeholder (do not
substitute a stock photo as if it were the product). Tap → `/product/<id>` (COMMERCE).
Errors: 400 (bad ids, `minPrice > maxPrice`, unknown sort, `q` shorter than 2, `pageSize > 100`, non-integer price, unknown city/area).

---------------------------------------------------------------------------------------------------------

## 5. Home feed

### GET /api/v1/home  (optional auth)
Query: `cityId` (uuid, optional). City used: `cityId` → else the signed-in user's city → else all cities (`city: null`).
Shape: see §0 (`{ city, banners, categories, popularServices, recommendedProducts, plantSections, reviews, ai }`).
`ai.introAvailable`: null signed out; true = the free intro AI design can still be claimed. Every section may be empty - hide it then.
Errors: 401 invalid/expired token, 400 unknown `cityId`.

---------------------------------------------------------------------------------------------------------

## 6. Search

### GET /api/v1/search
Rate limit: 120 requests/minute per IP.

| Query | Type | Notes |
|---|---|---|
| `q` | string, required, 2-100 | at least 2 letters/digits after removing `%`, `_`, `\` (else 400 `fields.q`) |
| `cityId`, `areaId` | uuid | products/suppliers deliver there, professionals serve there, service counts |
| `limit` | int 1-20 | items per group, default 5 |

Every word must match (case-insensitive substring); results are ranked by where the words match. Products,
professionals and suppliers use the list endpoints above (same visibility rules; `SEARCH_TOP` sponsored items first and flagged).
```ts
type SearchResultDTO = {
  query: string;                                                          // the cleaned query
  categories: { items: (CategoryRefDTO & { matchedSubcategories: SubcategoryRefDTO[] /* sections or sub-sections; `parent` set for sub-sections */ })[]; total: number };
  services: { items: ServiceDTO[]; total: number };
  products: { items: ProductCardDTO[]; total: number };
  professionals: { items: ProfessionalCardDTO[]; total: number };
  suppliers: { items: SupplierCardDTO[]; total: number };
};
```
Example (`q=grass` on the demo data, trimmed):
```json
{ "query": "grass",
  "categories": { "items": [ { "slug": "garden-maintenance", "matchedSubcategories": [ { "slug": "grass-cutting", "name": "Grass cutting", "kind": "SERVICE", "id": "…" } ], "…": "…" },
                            { "slug": "plants-soft-landscaping", "matchedSubcategories": [ { "slug": "lawn-grass", "…": "…" }, { "slug": "artificial-grass", "…": "…" } ], "…": "…" } ], "total": 2 },
  "services": { "items": [ { "slug": "lawn-grass-installation", "…": "…" }, { "slug": "artificial-grass-installation", "…": "…" } ], "total": 2 },
  "products": { "items": [ { "name": "Artificial grass 35 mm", "isSponsored": false, "…": "…" }, { "name": "Natural lawn grass sod", "…": "…" } ], "total": 2 },
  "professionals": { "items": [ { "displayName": "Sample - Green Thumb Gardeners", "…": "…" } ], "total": 1 },
  "suppliers": { "items": [ { "name": "Sample - Capital Landscape Supplies", "…": "…" } ], "total": 1 } }
```
"See all" → the list endpoint with the same `q` (`/catalog/products?q=`, `/catalog/professionals?q=`, …).
Errors: 400 (missing/short `q`, `limit > 20`, bad location), 429.

---------------------------------------------------------------------------------------------------------

## 7. Reviews

Rules: a review needs a **COMPLETED booking** owned by the author (target = its professional) or a **DELIVERED or
COMPLETED order** owned by the author (target = its supplier or one of its products). One review per
(author, booking | order, target). Ratings are integers 1-5. Visible reviews = `PUBLISHED` and `FLAGGED` (reported,
awaiting moderation - stays visible until an admin hides it). `HIDDEN` reviews are never shown.
`ratingAvg`/`ratingCount` of the professional / supplier / product are recomputed in the same transaction.

### GET /api/v1/reviews  (public)
| Query | Type | Notes |
|---|---|---|
| `targetType` | `PROFESSIONAL` \| `SUPPLIER` \| `PRODUCT` | required |
| `targetId` | uuid | required (professional profile id / supplier profile id / product id) |
| `rating` | int 1-5 | only this star rating |
| `withPhotos` | `true`/`false` | only reviews with photos |
| `sort` | `recent` (default) \| `rating_high` \| `rating_low` | |
| `page`, `pageSize` | int | default 20 |

Response `Paginated<ReviewDTO> & { summary: RatingSummaryDTO }`:
```json
{ "items": [ { "id": "01a1ff30-66f4-7444-93f5-f3639d0e87ab", "targetType": "PROFESSIONAL",
               "target": { "id": "01a1ff30-6599-…", "name": "Sample - Green Thumb Gardeners" },
               "rating": 5, "title": "Neat lawn work", "body": "Sample review for testing. …", "photos": [],
               "author": { "firstName": "Sample", "areaName": null, "cityName": "Islamabad" }, "response": null,
               "isVerifiedPurchase": false, "isDemo": true, "createdAt": "2026-11-21T17:38:44.596Z" } ],
  "page": 1, "pageSize": 20, "total": 1, "hasMore": false,
  "summary": { "ratingAvg": 5, "ratingCount": 1, "distribution": { "1": 0, "2": 0, "3": 0, "4": 0, "5": 1 } } }
```
Errors: 400, 404 when the target does not exist or is not public (unapproved/suspended profile; product never published).

### GET /api/v1/reviews/:id  (public)
One visible review → `ReviewDTO`. Errors: 404 (unknown or hidden), 400.

### GET /api/v1/reviews/eligibility?bookingId= | ?orderId=  (auth)
Exactly one of `bookingId` / `orderId` (uuid). Tells the `/review/new` screen what the user may review.
```ts
type ReviewEligibilityDTO = {
  source: { type: 'BOOKING' | 'ORDER'; id: string; ref: string /* PW-BKG-… / PW-ORD-… */; status: string };
  canReview: boolean;                    // at least one target can be reviewed now
  reason: 'NOT_COMPLETED' | 'NOT_DELIVERED' | 'ALREADY_REVIEWED' | null;
  message: string | null;                // user-facing explanation of reason
  targets: {
    targetType: ReviewTarget; targetId: string;
    productId: string | null;            // = targetId for PRODUCT targets (pass it to POST /reviews)
    name: string; imageUrl: string | null;
    reviewed: boolean; reviewId: string | null;
  }[];                                   // booking: [PROFESSIONAL]; order: [SUPPLIER, PRODUCT per ordered product]
};
```
```json
{ "source": { "type": "BOOKING", "id": "…", "ref": "PW-BKG-7K3D9Q", "status": "COMPLETED" }, "canReview": true, "reason": null, "message": null,
  "targets": [ { "targetType": "PROFESSIONAL", "targetId": "…", "productId": null, "name": "Green Thumb Gardeners", "imageUrl": null, "reviewed": false, "reviewId": null } ] }
```
Errors: 401, 403 (`FORBIDDEN`, someone else's booking/order), 404 unknown booking/order, 400 (none or both ids).
A booking that is not completed yet / an order not delivered yet is a **200** with `canReview: false` and the reason.

### POST /api/v1/reviews  (auth) → 201 ReviewDTO
Rate limit 20/hour per IP.
```ts
type CreateReviewBody = {
  bookingId?: string;          // exactly one of bookingId / orderId
  orderId?: string;
  targetType: ReviewTarget;    // booking → PROFESSIONAL; order → SUPPLIER or PRODUCT
  productId?: string;          // required for PRODUCT (must be an item of the order), forbidden otherwise
  rating: number;              // integer 1-5
  title?: string;              // ≤ 120, trimmed, empty → none
  body: string;                // 10-2000 characters, trimmed
  photoMediaIds?: string[];    // ≤ 6 ids of REVIEW_PHOTO uploads (POST /api/v1/media kind=REVIEW_PHOTO) owned by the author, not used in another review
};
```
Errors:
- 400 `VALIDATION_ERROR` - schema (rating not an integer 1-5, body < 10 chars, wrong targetType for the source,
  missing productId, both/neither ids), product not in the order (`fields.productId`), photo not yours / wrong kind /
  duplicate / already used (`fields.photoMediaIds`);
- 401 signed out;
- 403 `FORBIDDEN` - someone else's booking/order; booking not completed (`details.reason: "NOT_COMPLETED"`); order not
  delivered (`details.reason: "NOT_DELIVERED"`);
- 404 unknown booking/order;
- 409 `CONFLICT` - already reviewed (`details.reviewId`), also when the same review is submitted twice concurrently.

Side effects: target `ratingAvg`/`ratingCount` updated (same transaction); in-app notification `REVIEW_RECEIVED` to the
professional / supplier (`category` PROJECTS for professionals, ORDERS for suppliers/products;
`data: { route: "/reviews?targetType=…&targetId=…", reviewId, targetType, targetId }`).

### POST /api/v1/reviews/:id/response  (auth) → 200 ReviewDTO
Body `{ body: string /* 2-1000, trimmed */ }`. Only the reviewed owner (the professional for PROFESSIONAL reviews, the
supplier for SUPPLIER and PRODUCT reviews) may reply, once. Rate limit 30/hour per IP.
Errors: 400, 401, 403 not the owner, 404 unknown/hidden review, 409 already replied.
Side effect: notification `REVIEW_RESPONSE` to the review author (same `data.route`).

### POST /api/v1/reviews/:id/report  (auth) → 200
Body `{ reason: 'SPAM' | 'OFFENSIVE' | 'FALSE_INFORMATION' | 'PRIVATE_INFORMATION' | 'CONFLICT_OF_INTEREST' | 'OTHER', details?: string /* ≤ 500 */ }`.
Response `{ "reviewId": "…", "reported": true, "alreadyReported": false }` (idempotent per user: a repeat returns
`alreadyReported: true` and changes nothing). Rate limit 30/hour per IP.
Side effects: a `ReviewReport` row (reason/details for moderators), `reportCount + 1`, `lastReportedAt`, and a
`PUBLISHED` review becomes `FLAGGED` (moderation queue). The review stays visible until an admin hides it - reports
never hide reviews automatically (prevents abuse by competitors). Suggested UI: "Thanks - our team will review it."
Errors: 400, 401, 403 reporting your own review, 404 unknown/hidden review.

---------------------------------------------------------------------------------------------------------

## 8. Notes for other slices

- **COMMERCE**: reuse `src/modules/catalog/purchasable.ts` (`isProductPurchasable`, `purchasableProductWhere`,
  `isProductInStock`, `publicSupplierWhere`) for product detail / cart / checkout so the rule is identical everywhere.
  Product cards link to `/product/<id>`; storefront products come from `GET /catalog/products?supplierId=`.
- **ADMIN** (review moderation): after changing a review's `status` (HIDDEN ↔ PUBLISHED/FLAGGED) call
  `refreshTargetRating(tx, { type, id })` from `src/modules/reviews/service.ts` inside the same transaction. Moderation
  queue = `status = FLAGGED` (reasons in `ReviewReport`, `resolvedAt` for handled reports).
- **PAYMENTS / promotions**: sponsored listings are read live from `SponsoredListing` (status ACTIVE + date window);
  nothing else is needed for them to appear. `featuredUntil` on profiles/products is shown as "Featured" (not "Sponsored") -
  if a paid plan sets it, prefer a `SponsoredListing` so the "Sponsored" label is shown.
- **AI**: `ai.introAvailable` is computed from `AiCreditTxn(kind GRANT_INTRO)` and `COMPLETED AiPurchase` rows of the
  `INTRO` package vs its `perUserLimit` (`isAiIntroAvailable` in `src/modules/catalog/home.ts`). Record the intro grant
  in one of those for the flag to switch off.
- **PROJECTS**: popular services count `ProjectService` rows of non-draft, non-cancelled projects (last 90 days).
  Reviews of bookings require `Booking.status = COMPLETED`; the review form route is `/review/new?bookingId=`.
