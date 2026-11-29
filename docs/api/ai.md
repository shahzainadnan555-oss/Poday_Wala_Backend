# AI API - AI Garden Designer

> **Single-vendor (WS1, 2026-11-24).** Products in AI recommendations and estimates are Poday Wala products. Copy changed:
> "your professional will quote it" → "Poday Wala confirms this in your quotation (after a site visit if needed)"; "Confirmed by each
> supplier at checkout" → "Delivery fee is shown at checkout"; "Supplier prices as listed" → "Poday Wala prices as listed". Prompts
> describe Poday Wala as a landscaping company with its own team. `supplierName` stays in the AI DTOs for one release - never show it.
> Estimator copy likewise (delivery line label "Delivery").

Owner: **AI** slice - `src/modules/ai/**`, tests in `tests/ai/**` (46 tests).
Prefix: **`/api/v1/ai`**. Payment purpose **`AI_PACKAGE`** (handler in `src/modules/ai/register.ts`).
Contract: `docs/ARCHITECTURE.md` §3 (conventions) - JSON, ISO-8601 UTC dates, whole-rupee integer money,
errors `{ error: { code, message, details? } }` with a user-safe `message`. Provider research:
`docs/integrations/openai.md`.

## Contents

1. [Conventions](#1-conventions)
2. [The customer flow in one picture](#2-the-customer-flow)
3. [Shared types](#3-shared-types)
4. Endpoints
   - [GET /config](#get-apiv1aiconfig)
   - Packages & credits: [GET /packages](#get-apiv1aipackages) · [POST /packages/:id/purchase](#post-apiv1aipackagesidpurchase) · [GET /purchases/:id](#get-apiv1aipurchasesid) · [GET /wallet](#get-apiv1aiwallet) · [GET /wallet/transactions](#get-apiv1aiwallettransactions)
   - Sessions: [POST /sessions](#post-apiv1aisessions) · [GET /sessions](#get-apiv1aisessions) · [GET /sessions/:id](#get-apiv1aisessionsid) · [POST /sessions/:id/retry](#post-apiv1aisessionsidretry) · [DELETE /sessions/:id](#delete-apiv1aisessionsid)
   - Designs: [POST /sessions/:id/generations](#post-apiv1aisessionsidgenerations) · [GET /generations/:id](#get-apiv1aigenerationsid) · [POST /generations/:id/edit](#post-apiv1aigenerationsidedit) · [POST /generations/:id/save](#post-apiv1aigenerationsidsave) · [GET /designs](#get-apiv1aidesigns) · [POST /generations/:id/convert-to-project](#post-apiv1aigenerationsidconvert-to-project)
5. [Error codes](#5-error-codes)
6. [Side effects: credits, payments, ledger, notifications, cost accounting](#6-side-effects)
7. [Client cache & polling guide (TanStack Query)](#7-client-cache--polling-guide)
8. [Notes for other slices](#8-notes-for-other-slices)
9. [Configuration & operations](#9-configuration--operations)

---------------------------------------------------------------------------------------------------------

## 1. Conventions

**Auth.** `Authorization: Bearer <accessToken>`. Every endpoint except `GET /config` needs a signed-in user
holding the **`CUSTOMER`** role (active role does not matter) → otherwise 401 `UNAUTHORIZED` / 403 `FORBIDDEN`.
Claiming the **free intro** package additionally needs a verified mobile number (403
`PHONE_VERIFICATION_REQUIRED` → open `/onboarding/verify-phone?returnTo=/design/packages`).

**Own data only (no IDOR).** Sessions, generations and purchases of other users answer **404**
`NOT_FOUND` ("We could not find this design."), never 403. Photos (`originalMediaId`) must be the caller's own
`AI_ORIGINAL` upload (400 otherwise, same message for "missing" and "not yours").

**Asynchronous work + polling.** The photo analysis and every design (generation / edit) run in the background
of the API. The create calls return immediately (`201`) with `status` `ANALYZING` (session) or `QUEUED` /
`PROCESSING` (generation); the app polls `GET /sessions/:id` or `GET /generations/:id` until a terminal state
(see §7). A push/in-app notification is also created when a design finishes (§6).

**Images.** All AI images are **private**: `url` is a short-lived signed URL (valid ≥ 1 h, identical within a
15-minute window so it caches well). Refetch the parent resource when an image URL expires. The design image
has the **same aspect ratio** as the uploaded photo (e.g. photo 1000×750 → design 1536×1152), so a before/after
slider lines them up (`originalImage` = before, `generation.image` = after). The design is made from the
**centre crop** of the photo to the nearest supported ratio (4:3, 3:2, 16:9, 1:1, 3:4, 2:3, 9:16): render both
images in a box with the design's `width / height` ratio and `contentFit="cover"` and they align exactly.

**Honest labels (business rule 6).** Every design DTO carries `labels.concept` = "AI visual concept - not a
construction drawing" and `labels.estimate` = "Indicative estimate - not a quotation" - show them next to the
image and the estimate. Plants not sold on Poday Wala come with `availabilityLabel` "Not available on Poday Wala
yet" and no price. Sample (demo-seed) products have `isSample: true` / `product.isDemo: true` → "Sample" label.

**TEST MODE (development only).** When the server runs the dev simulator (`GET /config` →
`service.mode = "TEST_MODE"`), designs are a watermarked copy of the photo ("TEST MODE - simulated design -
configure OPENAI_API_KEY"), analyses and recommendations are deterministic samples built from REAL catalog
products, and every session/generation has `isSimulated: true` and `labels.testMode` set. Show a
`Callout tone="test-mode"` whenever `isSimulated` is true. The simulator can never run in production. In TEST
MODE an edit instruction containing `TEST_FLAG` is rejected by the simulated moderation (to try that UI state).

**Idempotency.** `POST /packages/:id/purchase`, `POST /sessions`, `POST /sessions/:id/generations`,
`POST /generations/:id/edit` and `POST /generations/:id/convert-to-project` accept an optional
`Idempotency-Key: <uuid>` header (`api.post(path, body, { idempotencyKey: true })`): a retried request with the
same key returns the original result (header `idempotent-replayed: true`) instead of spending a second credit.
Reusing a key with a different body → 409 `IDEMPOTENCY_KEY_REUSED`; same key still running → 409
`IDEMPOTENCY_IN_PROGRESS`. Send one key per user action (generate the key when the button is pressed).

**Validation errors.** 400 `VALIDATION_ERROR`, `details.fields` maps the field path to a message
(`"details.dimensions.widthFt"`, `"consent"`, `"originalMediaId"`, `"instruction"`, …); map them with
`applyFieldErrors(e, form.setError)`.

**Rate limits** (per IP, on top of the global 300/min): purchase 30/h, create session 30/h, retry 20/h,
delete 60/h, generations 60/h, edits 60/h, convert 30/h → 429 `RATE_LIMITED` (`details.retryAfterSeconds`).
Business limits are separate codes (§5): `AI_DAILY_LIMIT_REACHED`, `AI_TOO_MANY_IN_PROGRESS`,
`AI_BUDGET_EXHAUSTED`.

**Money.** Whole PKR integers; format with `formatPKR` → "Rs 1,999".

---------------------------------------------------------------------------------------------------------

## 2. The customer flow

```
GET /config ──► (consent text, option lists, TEST MODE?)
GET /packages ─► wallet 0 credits?
   ├─ free INTRO: POST /packages/:introId/purchase ─► 201 GRANTED (+1 design, +1 edit)        [verified phone]
   └─ paid:       POST /packages/:id/purchase ─► 201 PENDING_PAYMENT { payment.route }
                  router.push(payment.route)  = /pay?purpose=AI_PACKAGE&referenceId=<purchaseId>&returnTo=/design/packages
                  (PAYMENTS screens; on verified success credits are added - refetch GET /wallet)
POST /api/v1/media  multipart kind=AI_ORIGINAL (always private) ─► media.id
POST /sessions { originalMediaId, consent:true, cityId, details } ─► 201 session ANALYZING
poll GET /sessions/:id every 2 s ─► READY (analysis) | FAILED (error, canRetry)
POST /sessions/:id/generations { kind:"INITIAL" } ─► 201 { generation QUEUED, wallet }   (1 design credit)
poll GET /generations/:id every 3 s ─► SUCCEEDED (image, description, recommendations, estimate) | FAILED (credit returned)
   ├─ POST /generations/:id/edit { instruction } ─► new EDIT generation (1 edit credit)
   ├─ POST /sessions/:id/generations { kind:"VARIATION", style? } ─► another concept (1 design credit)
   ├─ POST /generations/:id/save ─► GET /designs
   └─ POST /generations/:id/convert-to-project ─► { projectId, route } ─► router.push(route)  (= /request/new?projectId=…)
DELETE /sessions/:id ─► deletes the session, its designs and its photos (privacy)
```

---------------------------------------------------------------------------------------------------------

## 3. Shared types

```ts
type AiServiceMode = 'LIVE' | 'TEST_MODE' | 'UNAVAILABLE';

interface AiServiceStatus {
  available: boolean;                 // false → AI endpoints answer 503 PROVIDER_NOT_CONFIGURED
  mode: AiServiceMode;
  message: string | null;             // UNAVAILABLE: "The AI Garden Designer is not available right now…"; TEST_MODE: test-mode label
  labels: { concept: string; estimate: string; testMode: string; notInCatalog: string };
  limits: { dailyGenerationLimit: number; maxInProgress: number; notesMaxLength: number; instructionMaxLength: number };
  consent: { version: string; text: string };   // show this text next to the consent checkbox
}

interface AiOption { value: string; label: string; description?: string }

interface AiOptions {
  spaceTypes: AiOption[];        // backyard | front_garden | farmhouse | empty_area | rooftop | patio | driveway | seating_area
  styles: AiOption[];            // modern | minimal | mughal | traditional | cottage | tropical | mediterranean | zen | low_water | family | formal | rustic
  plantPreferences: AiOption[];  // flowering | roses | shade_trees | fruit_trees | hedges | palms | climbers | succulents | herbs_vegetables | low_water_plants
  grass: AiOption[];             // natural | artificial | none | keep
  paving: AiOption[];            // interlocking_pavers | concrete_pavers | natural_stone | stepping_stones | gravel | none | keep
  tiles: AiOption[];             // porcelain | ceramic | anti_slip | natural_stone | none | keep
  lighting: AiOption[];          // solar_lights | path_lights | lamp_posts | spotlights | none | keep
  waterFeatures: AiOption[];     // fountain | pond | waterfall | none | keep
  maintenance: AiOption[];       // low | medium | high
}

interface AiPackage {
  id: string; code: 'INTRO' | 'BASIC' | 'MULTI' | 'PREMIUM' | string;
  name: string; description: string | null;
  price: number;                 // whole PKR, 0 = free
  isFree: boolean;
  generationCredits: number; editCredits: number; includesMaterialReport: boolean;
  validityDays: number | null;   // informational (not enforced yet - all seeded packages have none)
  perUserLimit: number | null;   // free packages: 1 (once per user)
  purchasedCount: number;        // completed purchases/claims by the caller
  canPurchase: boolean;
  unavailableReason: string | null;  // e.g. "You have already used your free design."
}

interface AiWallet { generationCredits: number; editCredits: number; reportCredits: number; introClaimed: boolean }
interface AiWalletWithUsage extends AiWallet {
  usage: { generationsToday: number; dailyGenerationLimit: number; inProgress: number; maxInProgress: number };
}

interface AiPurchase {
  id: string; packageId: string; packageCode: string; packageName: string;
  status: 'PENDING_PAYMENT' | 'COMPLETED' | 'FAILED';
  price: number;                 // price snapshot (whole PKR)
  paymentId: string | null; createdAt: string; completedAt: string | null;
}

interface AiCreditTxn {
  id: string;
  kind: 'GRANT_INTRO' | 'PURCHASE' | 'CONSUME' | 'REFUND' | 'ADMIN_ADJUST' | 'PROMO' | 'EXPIRE';
  generationDelta: number; editDelta: number; reportDelta: number;   // + added, − used/removed
  note: string | null; packageName: string | null; generationId: string | null; paymentId: string | null;
  createdAt: string;
}

interface AiImage { mediaId: string; url: string; width: number; height: number }   // url = signed, private

/** The customer's brief (POST /sessions `details`; returned as stored). */
interface DesignDetails {
  spaceType: string;                               // AiOptions.spaceTypes value
  dimensions: { lengthFt?: number; widthFt?: number };   // both or neither; feet, 0 < x ≤ 5000
  totalAreaSqft?: number;                          // 0 < x ≤ 2,000,000; wins over length × width
  budgetMin?: number; budgetMax?: number;          // whole PKR, min ≤ max
  style: string;
  plantPreferences: string[];                      // default []
  grass: string; paving: string; tiles: string; lighting: string; waterFeatures: string;
  maintenance: 'low' | 'medium' | 'high';
  notes?: string;                                  // ≤ 500 chars; contact details are removed before AI use
}

/** Photo analysis (customer-facing; null until READY). Area figures are rough - never used for prices. */
interface AiAnalysis {
  peopleVisible: 'NONE' | 'INCIDENTAL' | 'PROMINENT';
  summary: string;
  visibleArea: { description: string; sceneType: string; cameraView: string;
                 estimatedAreaSqft: { min: number | null; max: number | null; confidence: 'LOW' | 'MEDIUM' | 'HIGH' } };
  existingLayout: { groundSurface: string; description: string };
  visiblePlants: Array<{ name: string; type: string; condition: string; keepRecommended: boolean }>;
  structuresToPreserve: Array<{ type: string; location: string; note: string }>;
  currentPaving: { present: boolean; material: string | null; condition: 'GOOD' | 'FAIR' | 'POOR' | null; description: string };
  landscapingZones: Array<{ zone: Zone; location: string; approxSharePercent: number | null; note: string }>;
  designOpportunities: string[]; constraints: string[];
  lightAndOrientation: { sunExposure: 'FULL_SUN' | 'PARTIAL_SHADE' | 'FULL_SHADE' | 'UNKNOWN'; note: string } | null;
  measurementCaveats: string[];
}

type Zone = 'LAWN' | 'PLANTING_BEDS' | 'PATHS' | 'PATIO' | 'DRIVEWAY' | 'GRAVEL_DECOR' | 'WATER_FEATURE' | 'OTHER';

interface AiSessionSummary {
  id: string; ref: string;                       // "PW-AID-A1GX93"
  status: 'DRAFT' | 'ANALYZING' | 'READY' | 'FAILED';   // DRAFT is never returned today
  isSimulated: boolean;
  city: { id: string; name: string } | null;
  spaceType: string | null; spaceTypeLabel: string | null; style: string | null; styleLabel: string | null;
  originalImage: AiImage | null;                 // the customer's photo ("before")
  coverImage: AiImage | null;                    // latest successful design
  generationCount: number; savedCount: number;
  projectId: string | null;                      // last project created from this session
  error: string | null; errorCode: string | null; // FAILED only (user-safe message)
  canRetry: boolean;                             // FAILED with a temporary cause → POST /sessions/:id/retry
  createdAt: string; updatedAt: string;
}

interface AiSession extends AiSessionSummary {
  consentAt: string; consentVersion: string | null;
  details: DesignDetails;
  analysis: AiAnalysis | null;
  generations: AiGeneration[];                   // newest first
  wallet: AiWallet;
  actions: { canGenerateInitial: boolean; canGenerateVariation: boolean; canRetry: boolean; inProgress: number };
  labels: { concept: string; estimate: string; testMode: string | null };
}

interface AiGeneration {
  id: string; sessionId: string; parentGenerationId: string | null;   // EDIT → the design it edits
  kind: 'INITIAL' | 'VARIATION' | 'EDIT'; kindLabel: string;          // "Design concept" | "Design variation" | "Edited design"
  style: string | null; styleLabel: string | null;
  instruction: string | null;                    // EDIT: the customer's request
  status: 'QUEUED' | 'PROCESSING' | 'SUCCEEDED' | 'FAILED';
  isSimulated: boolean; isSaved: boolean; savedAt: string | null;
  image: AiImage | null;                         // SUCCEEDED only ("after")
  description: string | null;                    // AI description of the concept
  recommendations: AiRecommendations | null;     // SUCCEEDED only
  estimate: IndicativeEstimate | null;           // SUCCEEDED only
  error: string | null; errorCode: string | null; // FAILED only - the credit was returned
  canEdit: boolean; canSave: boolean; canConvert: boolean;
  projectId: string | null;                      // project created from this design (not cancelled)
  labels: { concept: string; estimate: string; testMode: string | null };
  createdAt: string; startedAt: string | null; completedAt: string | null;
}

interface AiRecommendedProduct {
  productId: string | null;                      // null = plant not sold on Poday Wala
  name: string; reason: string;
  price: number | null;                          // supplier price when the design was made (whole PKR / unit)
  unitLabel: string | null; supplierName: string | null;
  isSample: boolean;                             // demo-seed product → "Sample" label
  available: boolean;                            // still purchasable + delivered in the session city now
  availabilityLabel: string;                     // "Available on Poday Wala" | "No longer available" | "Not available on Poday Wala yet"
  product: ProductCardDTO | null;                // live CATALOG product card (docs/api/catalog.md) → /product/<id>
}

interface AiRecommendations {
  source: 'OPENAI' | 'SIMULATOR';
  zones: Array<{ zone: Zone; label: string; sharePercent: number; note: string }>;
  materials: Array<AiRecommendedProduct & { zone: Zone; zoneLabel: string; categorySlug: string }>;
  plants: Array<AiRecommendedProduct & { placement: string }>;
  tasks: Array<{ categoryId: string | null; categorySlug: string; categoryName: string | null;
                 serviceId: string | null; serviceName: string | null; title: string; description: string }>;
  careTips: string[];
  droppedSuggestions: number;                    // AI suggestions removed because they were not real catalog items
}

/** Deterministic indicative estimate (also copied to Project.indicativeEstimate on conversion). */
interface IndicativeEstimate {
  version: 1;
  label: 'Indicative estimate - not a quotation';
  currency: 'PKR';
  status: 'COMPLETE' | 'PARTIAL' | 'NEEDS_DIMENSIONS' | 'NO_PRICING_DATA';
  cityName: string;
  areaSqft: number | null;                       // from the customer's measurements only
  areaSource: 'TOTAL_AREA' | 'LENGTH_X_WIDTH' | null;
  wastagePercent: number;
  zones: Array<{ zone: Zone; label: string; sharePercent: number; areaSqft: number }>;
  lines: Array<{
    type: 'MATERIAL' | 'LABOUR' | 'TRANSPORT';
    description: string; productId: string | null; supplierName: string | null; rateCardKey: string | null;
    zone: Zone | null; quantity: number; unitLabel: string; unitPrice: number; total: number;
    basis: string;                               // how the quantity was derived, show as a caption
    isSample: boolean;                           // sample product / DEMO rate card
  }>;
  subtotals: { materials: number; labour: number; transport: number };
  total: number;                                 // sum of the lines (missing items excluded)
  missing: Array<{ item: string; reason: string }>;   // ALWAYS show: what is not included and why
  assumptions: string[];                         // show under "How we estimated this"
  usesSampleData: boolean;
  computedAt: string;
}
```

`NEEDS_DIMENSIONS` → no numbers (`total: 0`, `lines: []`): ask the customer for length & width next time
(the estimate is never based on the photo). `PARTIAL` → show the total as "from Rs X" with the `missing` list.

---------------------------------------------------------------------------------------------------------

## 4. Endpoints

### GET /api/v1/ai/config

Public (no auth). Service status, honest labels, limits, consent text and every option list for the design
form. Cache for the screen's lifetime.

**200**
```json
{
  "service": {
    "available": true,
    "mode": "TEST_MODE",
    "message": "TEST MODE - simulated design (no real AI was used)",
    "labels": {
      "concept": "AI visual concept - not a construction drawing",
      "estimate": "Indicative estimate - not a quotation",
      "testMode": "TEST MODE - simulated design (no real AI was used)",
      "notInCatalog": "Not available on Poday Wala yet"
    },
    "limits": { "dailyGenerationLimit": 20, "maxInProgress": 2, "notesMaxLength": 500, "instructionMaxLength": 500 },
    "consent": {
      "version": "2026-11-21",
      "text": "Your photo and the garden details you enter are sent to OpenAI (a US company) to create your design. OpenAI may keep them for up to 30 days for abuse monitoring and does not use them to train its models. Please use a photo of your outdoor space without people, and do not include car number plates or house numbers. Your photos and designs stay private to your account until you add them to a project request. You can delete a design session at any time."
    }
  },
  "options": {
    "spaceTypes": [{ "value": "backyard", "label": "Backyard" }, { "value": "front_garden", "label": "Front garden" }, "…"],
    "styles": [{ "value": "modern", "label": "Modern", "description": "Clean lines, geometric beds and neutral paving." }, "…"],
    "plantPreferences": ["…"], "grass": ["…"], "paving": ["…"], "tiles": ["…"], "lighting": ["…"], "waterFeatures": ["…"],
    "maintenance": [{ "value": "low", "label": "Low", "description": "A few minutes a week." }, "…"]
  }
}
```

---------------------------------------------------------------------------------------------------------

### GET /api/v1/ai/packages

`CUSTOMER`. Active packages (sorted), the caller's wallet and the service status.

**200** `{ items: AiPackage[], wallet: AiWallet, service: AiServiceStatus }`
```json
{
  "items": [
    { "id": "01a1ff22-e2b2-711b-ae6f-013f2d4899a0", "code": "INTRO", "name": "Free intro design", "description": "Try the AI Garden Designer once for free: 1 design concept and 1 edit.", "price": 0, "isFree": true, "generationCredits": 1, "editCredits": 1, "includesMaterialReport": false, "validityDays": null, "perUserLimit": 1, "purchasedCount": 1, "canPurchase": false, "unavailableReason": "You have already used your free design." },
    { "id": "01a1ff22-e2b2-711b-ae6f-05adc04b4e56", "code": "BASIC", "name": "Basic", "description": "1 design concept and 2 edits. Editable introductory test price.", "price": 499, "isFree": false, "generationCredits": 1, "editCredits": 2, "includesMaterialReport": false, "validityDays": null, "perUserLimit": null, "purchasedCount": 0, "canPurchase": true, "unavailableReason": null }
  ],
  "wallet": { "generationCredits": 0, "editCredits": 0, "reportCredits": 0, "introClaimed": true },
  "service": { "available": true, "mode": "LIVE", "message": null, "…": "…" }
}
```
When `service.available` is false every package has `canPurchase: false` and `unavailableReason` = the service
message.

---------------------------------------------------------------------------------------------------------

### POST /api/v1/ai/packages/:id/purchase

`CUSTOMER` (+ verified phone for a free package). Optional `Idempotency-Key`. No body.

- **Free package** (price 0, e.g. INTRO): credits are granted at once, at most `perUserLimit` (1) times per user
  → `status: "GRANTED"`.
- **Paid package**: creates (or reuses the caller's open one at the current price) an `AiPurchase`
  `PENDING_PAYMENT` with a price snapshot → `status: "PENDING_PAYMENT"`, `purpose: "AI_PACKAGE"`,
  `referenceId: <purchase.id>` and `payment` (same values + amount + ready route). Pay it through PAYMENTS:
  `router.push(payment.route)` (= `/pay?purpose=AI_PACKAGE&referenceId=<purchase.id>&returnTo=%2Fdesign%2Fpackages`).
  The amount is always the server's (`GET /api/v1/payments/payable?purpose=AI_PACKAGE&referenceId=…`); discount
  codes of scope `AI_PACKAGES` are accepted at payment time.

**201 (free)**
```json
{
  "status": "GRANTED",
  "purpose": null,
  "referenceId": null,
  "purchase":: { "id": "01a1ff87-7746-766e-ae98-8db3746a9736", "packageId": "01a1ff22-e2b2-711b-ae6f-013f2d4899a0", "packageCode": "INTRO", "packageName": "Free intro design", "status": "COMPLETED", "price": 0, "paymentId": null, "createdAt": "2026-11-21T19:13:50.406Z", "completedAt": "2026-11-21T19:13:50.405Z" },
  "payment": null,
  "wallet": { "generationCredits": 1, "editCredits": 1, "reportCredits": 0, "introClaimed": true }
}
```
**201 (paid)**
```json
{
  "status": "PENDING_PAYMENT",
  "purpose": "AI_PACKAGE",
  "referenceId": "01a1ff87-776c-7449-bd64-46d2c9e352a4",
  "purchase": { "id": "01a1ff87-776c-7449-bd64-46d2c9e352a4", "packageCode": "BASIC", "packageName": "Basic", "status": "PENDING_PAYMENT", "price": 499, "paymentId": null, "…": "…" },
  "payment": { "purpose": "AI_PACKAGE", "referenceId": "01a1ff87-776c-7449-bd64-46d2c9e352a4", "amount": 499, "route": "/pay?purpose=AI_PACKAGE&referenceId=01a1ff87-776c-7449-bd64-46d2c9e352a4&returnTo=%2Fdesign%2Fpackages" },
  "wallet": { "generationCredits": 1, "editCredits": 1, "reportCredits": 0, "introClaimed": true }
}
```
**Errors** 400 `VALIDATION_ERROR` (id not a uuid) · 404 `NOT_FOUND` (unknown/inactive package) · 403
`PHONE_VERIFICATION_REQUIRED` (free package, phone not verified) · 409 `ALREADY_CLAIMED` (free package used) ·
409 `PURCHASE_LIMIT_REACHED` (paid package with a per-user limit) · 503 `PROVIDER_NOT_CONFIGURED` (designer
unavailable - nothing is sold then) · 409 `IDEMPOTENCY_*` · 429 `RATE_LIMITED`.

**Side effects** free: `AiPurchase` COMPLETED (price 0) + `AiCreditTxn` GRANT_INTRO + wallet. Paid: see §6.

---------------------------------------------------------------------------------------------------------

### GET /api/v1/ai/purchases/:id

`CUSTOMER`, owner only. Status of a purchase (e.g. after returning from `/pay`) + the current wallet.

**200** `AiPurchase & { wallet: AiWallet }`
```json
{ "id": "01a1ff87-776c-7449-bd64-46d2c9e352a4", "packageId": "…", "packageCode": "BASIC", "packageName": "Basic", "status": "COMPLETED", "price": 499, "paymentId": "01a1ff94-97d7-719d-8d67-a5dbe1fc9040", "createdAt": "…", "completedAt": "…", "wallet": { "generationCredits": 1, "editCredits": 2, "reportCredits": 0, "introClaimed": true } }
```
**Errors** 404 `NOT_FOUND`.

---------------------------------------------------------------------------------------------------------

### GET /api/v1/ai/wallet

`CUSTOMER`. Credits and today's usage (Asia/Karachi day).

**200** `AiWalletWithUsage`
```json
{ "generationCredits": 0, "editCredits": 0, "reportCredits": 0, "introClaimed": true,
  "usage": { "generationsToday": 2, "dailyGenerationLimit": 20, "inProgress": 0, "maxInProgress": 2 } }
```

---------------------------------------------------------------------------------------------------------

### GET /api/v1/ai/wallet/transactions

`CUSTOMER`. Credit history, newest first. Query `page`, `pageSize` (≤ 100).

**200** `{ items: AiCreditTxn[], page, pageSize, total, hasMore }`
```json
{ "items": [
    { "id": "…", "kind": "CONSUME", "generationDelta": 0, "editDelta": -1, "reportDelta": 0, "note": "Design edit for PW-AID-SZ2Q9V", "packageName": null, "generationId": "…", "paymentId": null, "createdAt": "…" },
    { "id": "…", "kind": "GRANT_INTRO", "generationDelta": 1, "editDelta": 1, "reportDelta": 0, "note": "Free intro - Free intro design: 1 design, 1 edit", "packageName": "Free intro design", "generationId": null, "paymentId": null, "createdAt": "…" }
  ], "page": 1, "pageSize": 20, "total": 2, "hasMore": false }
```

---------------------------------------------------------------------------------------------------------

### POST /api/v1/ai/sessions

`CUSTOMER`. Optional `Idempotency-Key`. Starts a design session: validates the photo, stores the consent and
the brief, and queues the photo analysis (moderation + vision analysis). **No credit is used**, but the caller
must hold at least **1 design credit** (so people without credits are sent to the packages first).

Upload the photo first: `POST /api/v1/media` multipart `file`, `kind=AI_ORIGINAL` (always stored private,
EXIF/GPS stripped). Ask for a photo of the outdoor space without people.

**Body**
```ts
{
  originalMediaId: string;   // uuid of the caller's AI_ORIGINAL upload
  consent: true;             // must be literally true (show service.consent.text)
  cityId: string;            // a Pakistani city from /api/v1/locations/cities (ACTIVE or COMING_SOON)
  details: DesignDetails;    // §3
}
```
```json
{
  "originalMediaId": "01a1ff94-e32e-722b-b08d-4f4ed191070a",
  "consent": true,
  "cityId": "01a1ff22-e23a-75ed-a97d-c5f3250fa2ca",
  "details": {
    "spaceType": "front_garden", "dimensions": { "lengthFt": 30, "widthFt": 20 }, "budgetMax": 250000,
    "style": "mughal", "plantPreferences": ["roses", "hedges"], "grass": "natural", "paving": "natural_stone",
    "tiles": "none", "lighting": "path_lights", "waterFeatures": "none", "maintenance": "medium",
    "notes": "Keep the old guava tree."
  }
}
```
**201** `AiSession` with `status: "ANALYZING"`, `analysis: null`, `generations: []`, `actions.canGenerateInitial: false`.
Then poll `GET /sessions/:id`.

**Errors**
- 400 `VALIDATION_ERROR` - `details.fields.originalMediaId` (missing / not yours / not `AI_ORIGINAL` / not
  private: "This photo cannot be used. Please upload it again."), `consent` ("Please agree to the photo
  processing terms to continue."), `cityId` (unknown/inactive city), `details.*` (enums, "Enter both the length
  and the width (or leave both empty).", "The maximum budget must be at least the minimum budget.").
- 402 `INSUFFICIENT_CREDITS` - `details: { creditType: "generation", required: 1, available: 0, route: "/design/packages" }`.
- 429 `AI_DAILY_LIMIT_REACHED` - more than `ai.dailySessionLimitPerUser` (10) sessions today (`details.retryAfterSeconds` until Karachi midnight).
- 503 `PROVIDER_NOT_CONFIGURED` · 503 `AI_BUDGET_EXHAUSTED` (`details.retryAfterSeconds`) · 409 `IDEMPOTENCY_*`.

**Background result** (`GET /sessions/:id`):
- `READY` with `analysis`.
- `FAILED` with `errorCode` / `error` (user-safe) / `canRetry`:
  | errorCode | meaning | canRetry |
  |---|---|---|
  | `PHOTO_NOT_USABLE` | not an outdoor space, too dark/blurry, no ground visible, people are the subject, inappropriate (`error` says which) | no - start again with another photo |
  | `CONTENT_BLOCKED` | moderation flagged the photo or the notes | no |
  | `REFUSED` | the model declined | no |
  | `PROVIDER_ERROR`, `PROVIDER_BUSY`, `TIMEOUT`, `MALFORMED_OUTPUT`, `INCOMPLETE`, `PROVIDER_QUOTA`, `PROVIDER_NOT_CONFIGURED`, `BUDGET_EXHAUSTED`, `STALE`, `INTERNAL` | temporary | yes → `POST /sessions/:id/retry` |

---------------------------------------------------------------------------------------------------------

### GET /api/v1/ai/sessions

`CUSTOMER`. The caller's sessions, newest first. Query `page`, `pageSize`, optional `status`
(`ANALYZING|READY|FAILED|DRAFT`).

**200** `{ items: AiSessionSummary[], page, pageSize, total, hasMore }`
```json
{ "items": [ {
    "id": "01a1ff94-e345-70c9-8a90-db80aac321ac", "ref": "PW-AID-A1GX93", "status": "READY", "isSimulated": true,
    "city": { "id": "01a1ff22-e23a-75ed-a97d-c5f3250fa2ca", "name": "Rawalpindi" },
    "spaceType": "front_garden", "spaceTypeLabel": "Front garden", "style": "mughal", "styleLabel": "Mughal",
    "originalImage": { "mediaId": "…", "url": "http://localhost:4000/media/p/599f…jpg?exp=1795293000&sig=…", "width": 1000, "height": 750 },
    "coverImage": { "mediaId": "…", "url": "http://localhost:4000/media/p/046d…jpg?exp=1795293000&sig=…", "width": 1536, "height": 1152 },
    "generationCount": 1, "savedCount": 0, "projectId": null, "error": null, "errorCode": null, "canRetry": false,
    "createdAt": "2026-11-21T19:28:30.021Z", "updatedAt": "2026-11-21T19:28:31.637Z" } ],
  "page": 1, "pageSize": 20, "total": 1, "hasMore": false }
```

---------------------------------------------------------------------------------------------------------

### GET /api/v1/ai/sessions/:id

`CUSTOMER`, owner only. Everything the design screen needs: photo, brief, analysis, every generation
(newest first, with signed image URLs, recommendations and estimates), wallet and allowed actions.

**200** `AiSession`
```json
{
  "id": "01a1ff94-e345-70c9-8a90-db80aac321ac", "ref": "PW-AID-A1GX93", "status": "READY", "isSimulated": true,
  "city": { "id": "…", "name": "Rawalpindi" }, "spaceType": "front_garden", "spaceTypeLabel": "Front garden", "style": "mughal", "styleLabel": "Mughal",
  "originalImage": { "mediaId": "…", "url": "…", "width": 1000, "height": 750 },
  "coverImage": { "mediaId": "…", "url": "…", "width": 1536, "height": 1152 },
  "generationCount": 1, "savedCount": 0, "projectId": null, "error": null, "errorCode": null, "canRetry": false,
  "createdAt": "2026-11-21T19:28:30.021Z", "updatedAt": "2026-11-21T19:28:31.637Z",
  "consentAt": "2026-11-21T19:28:30.021Z", "consentVersion": "2026-11-21",
  "details": { "spaceType": "front_garden", "dimensions": { "lengthFt": 30, "widthFt": 20 }, "budgetMax": 250000, "style": "mughal", "plantPreferences": ["roses", "hedges"], "grass": "natural", "paving": "natural_stone", "tiles": "none", "lighting": "path_lights", "waterFeatures": "none", "maintenance": "medium", "notes": "Keep the old guava tree." },
  "analysis": {
    "peopleVisible": "NONE",
    "summary": "A sunny front garden with a boundary wall and room for planting beds.",
    "visibleArea": { "description": "…", "sceneType": "FRONT_YARD", "cameraView": "GROUND_LEVEL", "estimatedAreaSqft": { "min": null, "max": null, "confidence": "LOW" } },
    "existingLayout": { "groundSurface": "MIXED", "description": "…" },
    "visiblePlants": [],
    "structuresToPreserve": [{ "type": "HOUSE_FACADE", "location": "background", "note": "…" }],
    "currentPaving": { "present": false, "material": null, "condition": null, "description": "…" },
    "landscapingZones": [], "designOpportunities": ["…"], "constraints": ["…"], "lightAndOrientation": null, "measurementCaveats": ["…"]
  },
  "generations": ["AiGeneration (see GET /generations/:id)"],
  "wallet": { "generationCredits": 0, "editCredits": 2, "reportCredits": 0, "introClaimed": true },
  "actions": { "canGenerateInitial": false, "canGenerateVariation": true, "canRetry": false, "inProgress": 0 },
  "labels": { "concept": "AI visual concept - not a construction drawing", "estimate": "Indicative estimate - not a quotation", "testMode": "TEST MODE - simulated design (no real AI was used)" }
}
```
`actions` are hints for enabling buttons (credits are still checked by the server): `canGenerateInitial` = READY
and no live first concept; `canGenerateVariation` = READY and at least one finished design.

**Errors** 404 `NOT_FOUND`.

---------------------------------------------------------------------------------------------------------

### POST /api/v1/ai/sessions/:id/retry

`CUSTOMER`, owner only. Re-runs a FAILED analysis whose cause was temporary (`canRetry: true`). No body.

**200** `AiSession` with `status: "ANALYZING"` → poll again.
**Errors** 404 · 409 `CONFLICT` (`details.reason`: `NOT_FAILED` | `NOT_RETRYABLE` - "This photo cannot be used for
a design. Please start a new design with a different photo.") · 503 `PROVIDER_NOT_CONFIGURED` / `AI_BUDGET_EXHAUSTED`.

---------------------------------------------------------------------------------------------------------

### DELETE /api/v1/ai/sessions/:id

`CUSTOMER`, owner only. **Privacy delete**: removes the session, all its designs (generations) and the stored
images (original photo + every design image) - files and database rows. Images that are still used elsewhere
(e.g. the two photos copied into a project request created with convert-to-project, or the same photo used by
another session) are kept for that use. Credit history and cost records stay (detached).

**200**
```json
{ "deleted": true, "deletedImages": 1, "keptImages": 2, "message": "Design deleted. Photos you added to a project request stay with that project." }
```
(`message` is "Design and photos deleted." when nothing was kept.) Use `confirm({ destructive: true })` first.

**Errors** 404 · 409 `CONFLICT` `details.reason = "WORK_IN_PROGRESS"` ("Your design is still being created. Please
wait until it is ready, then delete it.") while the analysis or a generation is queued/running.

---------------------------------------------------------------------------------------------------------

### POST /api/v1/ai/sessions/:id/generations

`CUSTOMER`, owner only. Optional `Idempotency-Key`. Creates a design and **uses 1 design credit**
(`generationCredits`). The credit is **returned automatically** if the design fails.

**Body**
```ts
{ kind: 'INITIAL' | 'VARIATION'; style?: string /* AiOptions.styles value, default = the session's style */ }
```
- `INITIAL`: the first concept (once per session while it is not FAILED).
- `VARIATION`: another concept with a clearly different layout (needs a finished design in the session); pass
  `style` to try another style.

**201** `{ generation: AiGeneration, wallet: AiWalletWithUsage }` (generation `QUEUED` or already `PROCESSING`)
```json
{
  "generation": { "id": "01a1ff94-ea7a-7642-9c00-056f874cffcb", "sessionId": "01a1ff94-e345-70c9-8a90-db80aac321ac", "parentGenerationId": null, "kind": "INITIAL", "kindLabel": "Design concept", "style": "mughal", "styleLabel": "Mughal", "instruction": null, "status": "QUEUED", "isSimulated": false, "isSaved": false, "savedAt": null, "image": null, "description": null, "recommendations": null, "estimate": null, "error": null, "errorCode": null, "canEdit": false, "canSave": false, "canConvert": false, "projectId": null, "labels": { "concept": "AI visual concept - not a construction drawing", "estimate": "Indicative estimate - not a quotation", "testMode": null }, "createdAt": "2026-11-21T19:28:31.950Z", "startedAt": null, "completedAt": null },
  "wallet": { "generationCredits": 0, "editCredits": 2, "reportCredits": 0, "introClaimed": true, "usage": { "generationsToday": 1, "dailyGenerationLimit": 20, "inProgress": 1, "maxInProgress": 2 } }
}
```
**Errors** (checked in this order)
- 503 `PROVIDER_NOT_CONFIGURED` · 404 `NOT_FOUND`
- 409 `CONFLICT` `details.reason`: `SESSION_ANALYZING` ("We are still looking at your photo…") | `SESSION_NOT_READY`
- 503 `AI_BUDGET_EXHAUSTED` - Poday Wala's daily AI budget is used up ("…try again tomorrow - your credits are safe.")
- 429 `AI_TOO_MANY_IN_PROGRESS` - 2 designs already queued/running for this user (`details.retryAfterSeconds: 30`)
- 429 `AI_DAILY_LIMIT_REACHED` - `ai.dailyGenerationLimitPerUser` (20) designs today (designs + edits, failed ones not counted)
- 409 `CONFLICT` `details.reason`: `INITIAL_EXISTS` | `NO_CONCEPT_YET`
- 402 `INSUFFICIENT_CREDITS` - `details: { creditType: "generation", required: 1, available: 0, route: "/design/packages" }`
- 400 `VALIDATION_ERROR` (kind/style) · 409 `IDEMPOTENCY_*` · 429 `RATE_LIMITED`

---------------------------------------------------------------------------------------------------------

### GET /api/v1/ai/generations/:id

`CUSTOMER`, owner only. One design; poll it while `QUEUED`/`PROCESSING`.

**200** `AiGeneration` (SUCCEEDED, TEST MODE example, lists shortened)
```json
{
  "id": "01a1ff94-ea7a-7642-9c00-056f874cffcb", "sessionId": "01a1ff94-e345-70c9-8a90-db80aac321ac", "parentGenerationId": null,
  "kind": "INITIAL", "kindLabel": "Design concept", "style": "mughal", "styleLabel": "Mughal", "instruction": null,
  "status": "SUCCEEDED", "isSimulated": true, "isSaved": false, "savedAt": null,
  "image": { "mediaId": "01a1ff94-f3c6-73c3-bf8f-2e850d1b0f52", "url": "http://localhost:4000/media/p/046d3e93…jpg?exp=1795293000&sig=v3_Az…", "width": 1536, "height": 1152 },
  "description": "TEST MODE - simulated design: a mughal front garden concept. No real AI was used; configure OPENAI_API_KEY for real designs.",
  "recommendations": {
    "source": "SIMULATOR",
    "zones": [ { "zone": "LAWN", "label": "Lawn", "sharePercent": 53, "note": "Simulated layout" }, { "zone": "PLANTING_BEDS", "label": "Planting beds & planters", "sharePercent": 29, "note": "Simulated layout" }, { "zone": "PATHS", "label": "Paths & walkways", "sharePercent": 18, "note": "Simulated layout" } ],
    "materials": [ {
      "productId": "01a1ff30-5fa7-7157-9e93-c9d5e2a2d822", "name": "Natural lawn grass sod", "reason": "TEST MODE sample: natural lawn as requested",
      "price": 45, "unitLabel": "Per sq ft", "supplierName": "Sample - Margalla Nursery", "isSample": true,
      "available": true, "availabilityLabel": "Available on Poday Wala",
      "product": { "id": "01a1ff30-5fa7-7157-9e93-c9d5e2a2d822", "slug": "natural-lawn-grass-sod", "name": "Natural lawn grass sod", "imageUrl": "http://localhost:4000/media/2e57….jpg", "price": 45, "unitLabel": "Per sq ft", "minOrderQty": 50, "stepQty": 10, "supplier": { "id": "…", "slug": "sample-margalla-nursery", "name": "Sample - Margalla Nursery", "verified": true, "isDemo": true }, "inStock": true, "isSponsored": false, "isDemo": true, "…": "ProductCardDTO" },
      "zone": "LAWN", "zoneLabel": "Lawn", "categorySlug": "plants-soft-landscaping"
    } ],
    "plants": [
      { "productId": "01a1ff30-5f09-77c4-9b08-271c072f600c", "name": "Bougainvillea (2-3 ft)", "reason": "…", "price": 850, "unitLabel": "Per plant", "supplierName": "Sample - Margalla Nursery", "isSample": true, "available": true, "availabilityLabel": "Available on Poday Wala", "product": { "…": "ProductCardDTO" }, "placement": "Planting beds" },
      { "productId": null, "name": "Jasmine (motia)", "reason": "…", "price": null, "unitLabel": null, "supplierName": null, "isSample": false, "available": false, "availabilityLabel": "Not available on Poday Wala yet", "product": null, "placement": "Near the seating area" }
    ],
    "tasks": [ { "categoryId": "01a1ff22-e271-7679-9dcd-af683d87013f", "categorySlug": "groundwork-leveling", "categoryName": "Groundwork, Leveling & Preparation", "serviceId": "01a1ff22-e29e-7338-af9d-622c7b0fb2a4", "serviceName": "Ground leveling", "title": "Ground leveling", "description": "…" } ],
    "careTips": ["…"],
    "droppedSuggestions": 0
  },
  "estimate": {
    "version": 1, "label": "Indicative estimate - not a quotation", "currency": "PKR", "status": "PARTIAL", "cityName": "Rawalpindi",
    "areaSqft": 600, "areaSource": "LENGTH_X_WIDTH", "wastagePercent": 5,
    "zones": [ { "zone": "LAWN", "label": "Lawn", "sharePercent": 53, "areaSqft": 318 }, { "zone": "PLANTING_BEDS", "label": "Planting beds & planters", "sharePercent": 29, "areaSqft": 174 }, { "zone": "PATHS", "label": "Paths & walkways", "sharePercent": 18, "areaSqft": 108 } ],
    "lines": [
      { "type": "MATERIAL", "description": "Natural lawn grass sod", "productId": "01a1ff30-5fa7-…", "supplierName": "Sample - Margalla Nursery", "rateCardKey": null, "zone": "LAWN", "quantity": 340, "unitLabel": "sq ft", "unitPrice": 45, "total": 15300, "basis": "318 sq ft of lawn + 5% wastage", "isSample": true },
      { "type": "LABOUR", "description": "Light fixture installation", "productId": null, "supplierName": null, "rateCardKey": "light_installation", "zone": null, "quantity": 3, "unitLabel": "piece", "unitPrice": 1200, "total": 3600, "basis": "Number of lights", "isSample": true },
      { "type": "TRANSPORT", "description": "Material transport (per truckload, within city)", "productId": null, "supplierName": null, "rateCardKey": "material_transport", "zone": null, "quantity": 1, "unitLabel": "truckload", "unitPrice": 6500, "total": 6500, "basis": "One truckload within the city", "isSample": true }
    ],
    "subtotals": { "materials": 73800, "labour": 41700, "transport": 6500 },
    "total": 122000,
    "missing": [
      { "item": "Plants not sold on Poday Wala yet: Jasmine (motia)", "reason": "Not available on Poday Wala yet, so they have no price here." },
      { "item": "Organic compost (25 kg bag)", "reason": "Quantity depends on measurements on site (for example length, depth or layout)." },
      { "item": "Delivery charges", "reason": "Confirmed by each supplier at checkout." }
    ],
    "assumptions": [ "Garden size 600 sq ft (length × width you entered).", "Layout from the AI concept: Lawn 53%, Planting beds & planters 29%, Paths & walkways 18%.", "Wastage allowance of 5% on paving, tiles and grass; quantities rounded up to each supplier's pack size.", "…", "Some prices are SAMPLE data for testing, not real market prices.", "Quantities are only calculated from the measurements you enter - never from the photo. Your professional will measure on site." ],
    "usesSampleData": true,
    "computedAt": "2026-11-21T19:28:35.879Z"
  },
  "error": null, "errorCode": null, "canEdit": true, "canSave": true, "canConvert": true, "projectId": null,
  "labels": { "concept": "AI visual concept - not a construction drawing", "estimate": "Indicative estimate - not a quotation", "testMode": "TEST MODE - simulated design (no real AI was used)" },
  "createdAt": "2026-11-21T19:28:31.950Z", "startedAt": "2026-11-21T19:28:31.960Z", "completedAt": "2026-11-21T19:28:35.900Z"
}
```
**FAILED** example: `{ "status": "FAILED", "errorCode": "CONTENT_BLOCKED", "error": "We couldn't create a design from this photo or request. Please try another photo or different wording.", "image": null, "recommendations": null, "estimate": null, … }`
- the credit has already been returned (a `REFUND` credit transaction exists).

Generation `errorCode` values: `CONTENT_BLOCKED`, `REFUSED`, `PROVIDER_BUSY`, `PROVIDER_ERROR`, `PROVIDER_REJECTED`,
`PROVIDER_QUOTA`, `PROVIDER_NOT_CONFIGURED`, `TIMEOUT`, `MALFORMED_OUTPUT`, `INCOMPLETE`, `INVALID_IMAGE`,
`BUDGET_EXHAUSTED`, `STALE` (stopped after a server restart), `INTERNAL`. Show `error` (always user-safe).

**Errors** 404 `NOT_FOUND`.

---------------------------------------------------------------------------------------------------------

### POST /api/v1/ai/generations/:id/edit

`CUSTOMER`, owner only. Optional `Idempotency-Key`. Asks for one change to a finished design (e.g. "make the
path wider", "add a fountain"); **uses 1 edit credit** (returned if the edit fails). The instruction is first
checked by OpenAI moderation (free, nothing is charged when it is rejected) and is inserted into a fixed,
landscaping-only template: only garden elements may change; the house and structures stay as in the photo.

**Body** `{ instruction: string /* 3–500 characters */ }`

**201** `{ generation: AiGeneration /* kind EDIT, parentGenerationId = :id, instruction */, wallet: AiWalletWithUsage }`
→ poll `GET /generations/:newId`.

**Errors**
- 400 `VALIDATION_ERROR` - `fields.instruction` (length) **or** `details.reason = "AI_CONTENT_BLOCKED"` ("We can't make
  this change. Please describe a change to the garden, for example plants, paving, lighting or a water feature.")
- 404 · 409 `CONFLICT` (`NOT_EDITABLE` - the design is not finished; `SESSION_NOT_READY`)
- 402 `INSUFFICIENT_CREDITS` (`details.creditType: "edit"`) · 429 `AI_TOO_MANY_IN_PROGRESS` / `AI_DAILY_LIMIT_REACHED`
- 502 `PROVIDER_ERROR` (the request could not be checked right now - nothing charged) · 503 `PROVIDER_NOT_CONFIGURED` / `AI_BUDGET_EXHAUSTED`

---------------------------------------------------------------------------------------------------------

### POST /api/v1/ai/generations/:id/save

`CUSTOMER`, owner only. Saves (default) or un-saves a finished design. Idempotent.

**Body** `{ saved?: boolean /* default true */ }` - send `{}` to save (an empty JSON body is rejected by the server).

**200** `AiGeneration` (`isSaved`, `savedAt` updated).
**Errors** 404 · 409 `CONFLICT` (`NOT_FINISHED`).

---------------------------------------------------------------------------------------------------------

### GET /api/v1/ai/designs

`CUSTOMER`. The caller's saved designs, most recently saved first. Query `page`, `pageSize`.

**200** `{ items: AiSavedDesign[], page, pageSize, total, hasMore }`
```ts
interface AiSavedDesign {
  generationId: string; sessionId: string; sessionRef: string; kind: 'INITIAL' | 'VARIATION' | 'EDIT';
  styleLabel: string | null; spaceTypeLabel: string | null; city: { id: string; name: string } | null;
  image: AiImage | null; description: string | null;
  estimateTotal: number | null;      // null unless the estimate has numbers (COMPLETE / PARTIAL)
  estimateStatus: IndicativeEstimate['status'] | null;
  isSimulated: boolean; projectId: string | null; savedAt: string | null; createdAt: string;
  labels: { concept: string; estimate: string; testMode: string | null };
}
```
```json
{ "items": [ { "generationId": "01a1ff87-812c-75cd-a325-3edcad93935f", "sessionId": "01a1ff87-785e-746d-87b3-96244c6ad6ac", "sessionRef": "PW-AID-SZ2Q9V", "kind": "INITIAL", "styleLabel": "Modern", "spaceTypeLabel": "Backyard", "city": { "id": "…", "name": "Islamabad" }, "image": { "mediaId": "…", "url": "…", "width": 1536, "height": 1152 }, "description": "…", "estimateTotal": 175080, "estimateStatus": "PARTIAL", "isSimulated": true, "projectId": null, "savedAt": "2026-11-21T19:14:33.027Z", "createdAt": "2026-11-21T19:13:52.940Z", "labels": { "concept": "AI visual concept - not a construction drawing", "estimate": "Indicative estimate - not a quotation", "testMode": "TEST MODE - simulated design (no real AI was used)" } } ],
  "page": 1, "pageSize": 20, "total": 1, "hasMore": false }
```

---------------------------------------------------------------------------------------------------------

### POST /api/v1/ai/generations/:id/convert-to-project

`CUSTOMER`, owner only. Optional `Idempotency-Key`. No body. "Get this design installed": creates a **DRAFT**
project (PROJECTS slice, `createDraftProject`) from a finished design, once per design:

| Project field | Value |
|---|---|
| `source` / `status` | `AI_DESIGN` / `DRAFT` |
| `aiDesignId` | this generation |
| `title` | "<Style> <space type> makeover", e.g. "Modern backyard makeover" |
| `description` | the AI description + "Created from AI design PW-AID-… AI visual concept - not a construction drawing. Any cost shown is an indicative estimate - not a quotation." + the customer's notes |
| `categories` / `services` | inferred from the recommendations (task categories, product categories, plants) / task services |
| `photos` | the original photo (`AI_ORIGINAL`, "Current space (customer photo)") + the design (`AI_DESIGN`, "AI visual concept - not a construction drawing") - references to the same private media |
| `cityId`, `areaSqft`, `dimensions`, `budgetMin/Max`, `propertyType` | from the session (farmhouse → `FARMHOUSE`, else `HOUSE`) |
| `indicativeEstimate` | the generation's `IndicativeEstimate` (§3) |
| `materialsList` | `MaterialsList` (§8) |

The session's `projectId` is set. A second call returns the existing project (unless it was cancelled).

**201 (created)** / **200 (already existed)**
```json
{ "projectId": "01a1ff88-1e56-70fe-88bb-1d1facea0f34", "ref": "PW-PRJ-JXZ0KT", "status": "DRAFT", "route": "/request/new?projectId=01a1ff88-1e56-70fe-88bb-1d1facea0f34", "created": true }
```
`route` is `/request/new?projectId=…` for a DRAFT, else `/project/<id>` → `router.push(route)`.

**Errors** 404 · 409 `CONFLICT` (`NOT_FINISHED`) · 400 `VALIDATION_ERROR` (design without a city) · 409 `IDEMPOTENCY_*`.

---------------------------------------------------------------------------------------------------------

## 5. Error codes

| HTTP | code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | invalid input (`details.fields`); `details.reason = "AI_CONTENT_BLOCKED"` for a rejected edit instruction |
| 401 | `UNAUTHORIZED` | not signed in / session ended |
| 402 | `INSUFFICIENT_CREDITS` | no design / edit credit (`details.creditType`, `required`, `available`, `route: "/design/packages"`) |
| 403 | `FORBIDDEN` | no `CUSTOMER` role, suspended account |
| 403 | `PHONE_VERIFICATION_REQUIRED` | claiming the free intro without a verified phone |
| 404 | `NOT_FOUND` | unknown or someone else's package/purchase/session/generation |
| 409 | `CONFLICT` | state conflicts (`details.reason`: `SESSION_ANALYZING`, `SESSION_NOT_READY`, `INITIAL_EXISTS`, `NO_CONCEPT_YET`, `NOT_EDITABLE`, `NOT_FINISHED`, `NOT_FAILED`, `NOT_RETRYABLE`, `WORK_IN_PROGRESS`) |
| 409 | `ALREADY_CLAIMED` | free package already used |
| 409 | `PURCHASE_LIMIT_REACHED` | paid package with a per-user limit |
| 409 | `IDEMPOTENCY_KEY_REUSED` / `IDEMPOTENCY_IN_PROGRESS` | Idempotency-Key misuse |
| 429 | `AI_TOO_MANY_IN_PROGRESS` | 2 designs already being created (`details.retryAfterSeconds`) |
| 429 | `AI_DAILY_LIMIT_REACHED` | daily designs/sessions limit (`details.retryAfterSeconds` until Karachi midnight) |
| 429 | `RATE_LIMITED` | per-IP route limit |
| 502 | `PROVIDER_ERROR` | the edit instruction could not be moderated right now |
| 503 | `PROVIDER_NOT_CONFIGURED` | neither OpenAI nor the dev simulator is configured |
| 503 | `AI_BUDGET_EXHAUSTED` | Poday Wala's daily AI spend limit reached (`details.retryAfterSeconds`) |

Payment-side codes for `AI_PACKAGE` (returned by `/api/v1/payments…` via the purpose handler): 404
`NOT_FOUND` (purchase not yours), 409 `ALREADY_PAID`, 409 `PURCHASE_CLOSED`, 409 `PACKAGE_UNAVAILABLE`,
409 `PURCHASE_LIMIT_REACHED`.

---------------------------------------------------------------------------------------------------------

## 6. Side effects

**Credits (AiCreditWallet + AiCreditTxn).** Every change locks the wallet row and writes a transaction:
`GRANT_INTRO` (free package), `PURCHASE` (paid package, linked to the payment), `CONSUME` (−1 generation or −1
edit, linked to the generation), `REFUND` (+1 when that generation FAILED - exactly once), `ADMIN_ADJUST`
(e.g. unused credits removed after a package payment was refunded). A PREMIUM purchase also adds 1
`reportCredits` (recorded entitlement for the material & cost report; every design already includes its
indicative estimate and materials list - see §8).

**Payments (purpose `AI_PACKAGE`, `src/modules/ai/register.ts`).**
- `resolvePayable`: the `AiPurchase` (referenceId) must be the payer's, `PENDING_PAYMENT`, its package active (and
  any per-user limit not reached); amount = the purchase's price snapshot (whole PKR). Description e.g. "Poday
  Wala AI Garden Designer - Basic (1 design concept, 2 edits)".
- `onSucceeded` (inside the PAYMENTS transaction, idempotent): purchase `COMPLETED` (+ `paymentId`), credits
  granted (`PURCHASE`), ledger `PAYMENT_CAPTURE` **Dr `GATEWAY_CLEARING` / Cr `PLATFORM_AI_REVENUE`** for the
  amount actually paid (after any discount). PAYMENTS creates the invoice and sends the payment notifications.
- `onFailed`: nothing - the purchase stays `PENDING_PAYMENT` so the customer can retry with another method.
- `onRefunded`: removes the refunded share of the package's still-unused credits (never below zero) with an
  `ADMIN_ADJUST` transaction; the ledger reversal itself is posted by PAYMENTS.

**Notifications** (category `AI`, after the work finishes; `data.route = "/design/<sessionId>"`, plus
`sessionId`, `generationId`):
- `AI_DESIGN_READY` - "Your garden design is ready" ("Your test design is ready" in TEST MODE).
- `AI_DESIGN_FAILED` - "We couldn't create your design" + the reason + "Your credit has been returned."

**Cost accounting (AiRequest).** One row per OpenAI call (moderation, vision analysis, image edit,
recommendation - including failed attempts and retries): model, endpoint, tokens, image count, latency,
`x-request-id`, status/error code, `costUsdMicros` (price table `src/modules/ai/pricing.ts`, overridable with the
`ai.pricing` setting) and `costPkr` (at `ai.usdToPkr`). Simulated calls are recorded with model
`poday-wala-simulator` and cost 0. The id of each row is sent to OpenAI as `X-Client-Request-Id`.

**Privacy.** Photos are re-encoded without EXIF/GPS; prompts never contain names, addresses or phone numbers
(contact details are stripped from notes and instructions); OpenAI calls use `store: false` and a hashed
`safety_identifier`; `DELETE /sessions/:id` deletes the images.

**Background recovery.** On boot (and 2¼ min later) and every minute (job `ai.recoverStale`), designs/analyses
whose worker stopped sending heartbeats for 2 minutes are marked FAILED (`STALE`, credit returned); queued work
that was never started is re-queued (or failed + refunded after 1 hour).

---------------------------------------------------------------------------------------------------------

## 7. Client cache & polling guide

| Query key | Endpoint | Invalidate after |
|---|---|---|
| `['ai','config']` | GET /config | - (staleTime 10 min) |
| `['ai','packages']` | GET /packages | purchase, payment success (on return from `/pay`) |
| `['ai','wallet']` | GET /wallet | purchase, create generation, edit, a generation reaching FAILED (refund), payment success |
| `['ai','wallet','transactions', page]` | GET /wallet/transactions | same as wallet |
| `['ai','purchase', id]` | GET /purchases/:id | payment success |
| `['ai','sessions', {status,page}]` | GET /sessions | create / delete session, generation finished |
| `['ai','session', id]` | GET /sessions/:id | retry, create generation, edit, save, convert, generation finished |
| `['ai','generation', id]` | GET /generations/:id | save, convert |
| `['ai','designs', page]` | GET /designs | save / unsave, delete session |

Polling: `refetchInterval: (q) => q.state.data?.status === 'ANALYZING' ? 2000 : false` for a session and
`['QUEUED','PROCESSING'].includes(status) ? 3000 : false` for a generation (stop on terminal states; when the
generation finishes, invalidate `['ai','session',sessionId]` and `['ai','wallet']`). Live OpenAI designs usually
take 30-120 s (show a progress state with the labels); TEST MODE takes a few seconds. Signed image URLs live
≥ 1 h - keep `staleTime` below 30 min for screens that show images.

---------------------------------------------------------------------------------------------------------

## 8. Notes for other slices

- **FRONTEND (AI screens)** - routes `(tabs)/design` (intro, uses `aiIntroPhotos` - never label them as AI output),
  `design/new` (photo → brief → consent → `POST /sessions`), `design/[sessionId]` (analysis, designs, before/after,
  recommendations, estimate, edit, variation, save, "Get this design installed"), `design/packages`, `designs`.
  Show `labels.concept` on every AI image, `labels.estimate` on every estimate, `missing` + `assumptions`
  under the estimate, "Sample" for `isSample`, and the TEST MODE callout when `isSimulated`.
- **PROJECTS** - `Project.indicativeEstimate` = `IndicativeEstimate` (§3) and `Project.materialsList` =
  ```ts
  interface MaterialsList {
    label: 'Materials suggested by the AI designer (indicative)';
    items: Array<{ kind: 'MATERIAL' | 'PLANT'; productId: string | null; name: string; quantity: number | null;
                   unitLabel: string | null; unitPrice: number | null; lineTotal: number | null; supplierName: string | null;
                   available: boolean; note: string | null /* "Quantity to be confirmed" | "Not available on Poday Wala yet" */ }>;
  }
  ```
  The project's photos reference the session's private media; deleting the AI session keeps them (they are still
  attached to the project). `aiDesignId` becomes null if the AI session is deleted.
- **PAYMENTS** - purpose `AI_PACKAGE` registered (§6). `payments.payable` description and amount come from the
  handler; payment-time discount codes of scope `AI_PACKAGES` apply (the handler books the amount actually paid).
- **ADMIN** - call `getAiUsageSummary(from: Date, to: Date)` from `src/modules/ai/usage.ts` →
  `{ requests {total, succeeded, failed, simulated, byOperation}, generations {…, byKind}, sessions, failures,
  cost {usdMicros, usd, pkr}, revenue {grossPkr, refundedPkr, netPkr, paidPurchases, freeGrants,
  simulatedPaymentsPkr}, marginPkr, credits {granted, consumed, refunded}, usdToPkr }` (revenue = verified AI
  package payments net of refunds; dev-simulator payments are excluded and reported separately). Raw rows:
  `prisma.aiRequest` (cost per call), `aiPurchase`, `aiCreditTxn`. Settings to expose: `ai.usdToPkr`,
  `ai.dailyGenerationLimitPerUser`, `ai.globalDailyBudgetUsd`, `ai.dailySessionLimitPerUser` (default 10),
  `ai.pricing` (price overrides, see `src/modules/ai/pricing.ts`), `estimator.wastagePercent`.
- **AUTH (account deletion)** - call `purgeAiDataForUser(userId)` from `src/modules/ai/service.ts` after the account
  is anonymised: it stops running designs and deletes every AI session and its images (never throws).
- **ENGAGEMENT** - notification types `AI_DESIGN_READY` / `AI_DESIGN_FAILED`, category `AI`, deep link `data.route`.

---------------------------------------------------------------------------------------------------------

## 9. Configuration & operations

Environment (`.env.example`, AI section; parsed by `src/modules/ai/config.ts`, defaults from
`docs/integrations/openai.md`): `OPENAI_API_KEY` (secret), `OPENAI_ORG_ID`, `OPENAI_PROJECT_ID`, `OPENAI_BASE_URL`,
`OPENAI_SAFETY_ID_SECRET` (secret, required in production with a key), `OPENAI_VISION_MODEL` (`gpt-6.1-terra`),
`OPENAI_VISION_REASONING_EFFORT` (`medium`), `OPENAI_IMAGE_MODEL` (`gpt-image-2.6-sunburst`),
`OPENAI_IMAGE_QUALITY` (`high`), `OPENAI_IMAGE_SIZE` (`match` | `standard` | `WxH`), `OPENAI_IMAGE_OUTPUT_FORMAT`
(`jpeg`), `OPENAI_IMAGE_OUTPUT_COMPRESSION` (90), `OPENAI_TIMEOUT_MS` / `OPENAI_IMAGE_TIMEOUT_MS` (240000) /
`OPENAI_TEXT_TIMEOUT_MS` (120000), `OPENAI_MAX_CONCURRENT_IMAGE_JOBS` (3), `OPENAI_LOG`, `AI_SIMULATOR_ENABLED`
(dev only), `AI_SIMULATOR_DELAY_MS` (1500).

Mode: simulator (dev, flag on) > OpenAI (key set) > unavailable (503). The server refuses to boot with a model
that has no price, a retired model, an invalid size/timeout, or - in production - `OPENAI_LOG=debug`, a non-https
base URL, or a key without a strong `OPENAI_SAFETY_ID_SECRET`.

OpenAI calls (see openai.md §11): Images API `POST /v1/images/edits` (photo as the edited image; for EDIT the
previous design is edited and the original photo is sent as a second, reference image; aspect-matched size; one
automatic fallback to a standard size if a custom size is rejected; `maxRetries: 0`, own retry policy);
Responses API with strict Structured Outputs (`garden_analysis`, `garden_recommendations` with enums of real
candidate refs - each candidate product of the city gets a short ref (P01 plants, M01 materials, S01 services)
that the server maps 1:1 back to the product/service id; the city's RateCards are passed as context only),
`store: false`, explicit prompt caching; free `omni-moderation-latest` on the photo, the notes
and every edit instruction.

Before launch (owner): create the OpenAI organization/projects, complete API Organization Verification, add
prepaid credits and hard spend limits, set `OPENAI_API_KEY` + `OPENAI_SAFETY_ID_SECRET`, run the one-time smoke
test of openai.md §6.3 (confirms the custom size `1536x1152` on GPT-Image-2.6 and real token usage), and adjust
`ai.globalDailyBudgetUsd` (default $50/day).
