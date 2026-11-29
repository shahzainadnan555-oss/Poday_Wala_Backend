/**
 * Pavers & Hard Landscaping catalogue import - lists the owner's pavers range (products + services) under the
 * category "pavers-hard-landscaping".  Run: npm run db:seed:pavers   (needs the reference seed first)
 *
 * Single-vendor (docs/SINGLE_VENDOR_PLAN.md): Poday Wala sells every product (via the hidden house store,
 * src/lib/house.ts) and its own team does every service.
 *
 * Data: prisma/seed-data/pavers-catalog.json - one entry per catalogue line (421): owner group (section),
 * sub-section (Products / Laying patterns / Installation & care), name, kind (product | accessory | pattern |
 * service), spec, unit (free text), basis (material | labour | supply+install | quote), quoteOnly, researched
 * online market price (marketPrice, marketLow/High, sources, notes) and the selling price (= market x 1.5,
 * rounded). Prices are whole PKR (ARCHITECTURE §2).
 *
 * What it does (idempotent - safe to re-run; the file is the source of truth for the items it lists):
 *   1. Units: adds PER_TON, PER_LITRE, PER_PACK, PER_SET, PER_ROLL when missing (never changes existing units).
 *   2. Tree: the 12 owner groups become level-2 sections of the category (slug = `section`, owner order), each
 *      with level-3 sub-sections "Products" / "Laying patterns" / "Installation & care" where it has items.
 *      Legacy pavers subcategories: their products / services are moved into the matching new section
 *      (LEGACY_PLACEMENT - placement only, nothing else changes), then every legacy subcategory left without
 *      products and services is hidden (active = false). Nothing is ever deleted.
 *   3. kind product / accessory → Product of the house store in the section's "Products" sub-section
 *      (matched by slug = slugify(key)). Priced: price = catalogue price. Quote-only: quoteOnly = true, price 0
 *      ("Price on quotation", never purchasable). trackInventory false, minOrderQty 1, stepQty 1.
 *      Admin-only research (market price, range, sources) → an AdminNote on the product (staff "Notes" panel).
 *   4. kind service / pattern → Service in the section's "Laying patterns" / "Installation & care" sub-section
 *      (matched by slug = slugify(key)). Priced: an active all-cities RateCard (the single-vendor service price,
 *      catalog/service-prices.ts → "From Rs X per sq ft · indicative") with the research in its admin-only
 *      `notes`. Quote-only: no active card → "Price on quotation".
 *   5. Products / services this importer created earlier that are no longer in the file are switched off
 *      (product INACTIVE, service inactive + its cards inactive).
 *   6. Photos (CLI run, or options.photos): only the owner's Pixabay photos are used
 *      (prisma/seed-data/pixabay-photos/<key>.jpg, see prisma/apply-pixabay-photos.ts). A product without photos
 *      gets its Pixabay photo, a service without a photo gets it as Service.imageMediaId; existing photos are never
 *      replaced here (npm run db:photos:pixabay does that). No other photo source is ever attached.
 * With options.categorySlug the same importer fills another category: "outdoor-tiling-flooring" from
 * prisma/seed-data/tiling-catalog.json (npm run db:seed:tiling; owner decision 2026-11-26).
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { prisma, type CatalogKind, type Db, type PrismaClientInstance, type UnitDimension } from '../src/lib/db';
import { ensureHouse } from '../src/lib/house';
import { logger } from '../src/lib/logger';
import { saveUpload } from '../src/modules/media/service';
import { loadPixabayManifest, pixabayPhotoFile } from './apply-pixabay-photos';
import { slugify } from './seed-data/reference';

// -----------------------------------------------------------------------------------------------------
// Data format
// -----------------------------------------------------------------------------------------------------

export interface PaverSource {
  url: string;
  publisher?: string;
  pricePKR?: string | number | null;
  unit?: string;
  date?: string;
}

export interface PaverEntry {
  /** Stable id, "<section>--<item>". */
  key: string;
  section: string;
  sectionName: string;
  subsection: string;
  subsectionName: 'Products' | 'Laying patterns' | 'Installation & care';
  name: string;
  kind: 'product' | 'accessory' | 'pattern' | 'service';
  spec: string | null;
  /** Free text, e.g. "per sq ft", "per piece (2 ft panel)", "per sq ft / per job"; null = not stated. */
  unit: string | null;
  basis: 'material' | 'labour' | 'supply+install' | 'quote';
  quoteOnly: boolean;
  /** Researched online market price (PKR per unit), null for quote-only lines. */
  marketPrice: number | null;
  marketLow?: number | null;
  marketHigh?: number | null;
  /** Selling price (whole PKR per unit) = market x 1.5 rounded; null for quote-only lines. */
  price: number | null;
  pricePerSqM?: number | null;
  confidence?: string | null;
  sources: PaverSource[];
  notes?: string | null;
}

export const PAVERS_CATEGORY = 'pavers-hard-landscaping';
const DEFAULT_FILE = resolve(process.cwd(), 'prisma', 'seed-data', 'pavers-catalog.json');
/** Marks the AdminNote this importer owns on each product (one per product, updated in place). */
export const RESEARCH_NOTE_MARKER = '[Pavers import] Market research';
const SQ_M_PER_SQ_FT = 10.7639;
/** Legacy level-2 subcategories are listed after the owner's 12 groups. */
const LEGACY_SORT_OFFSET = 1000;
/** Services of this import come after the reference services in the category's service list. */
const SERVICE_SORT_BASE = 1000;

/** lucide icon names for the section tiles (the app falls back to a package icon for names it does not know). */
const SECTION_ICONS: Readonly<Record<string, string>> = {
  'interlocking-pavers': 'brick-wall',
  'concrete-pavers': 'boxes',
  'natural-stone-pavers': 'mountain',
  'outdoor-floor-tiles': 'layout-grid',
  'kerbstones-edging': 'route',
  'stepping-stones': 'footprints',
  'gravel-decorative-stones': 'gem',
  'patio-garden-slabs': 'grid-2x2',
  'retaining-wall-blocks': 'layers',
  'garden-borders-edging': 'fence',
  'decking-outdoor-flooring': 'rows-3',
  'hard-landscaping-accessories': 'wrench',
};

const SUBSECTIONS = {
  Products: { suffix: 'products', kind: 'PRODUCT', sortOrder: 1 },
  'Laying patterns': { suffix: 'laying-patterns', kind: 'SERVICE', sortOrder: 2 },
  'Installation & care': { suffix: 'installation-care', kind: 'SERVICE', sortOrder: 3 },
} as const satisfies Record<PaverEntry['subsectionName'], { suffix: string; kind: CatalogKind; sortOrder: number }>;

/**
 * Legacy pavers subcategories (reference seed) → the new section whose sub-sections take their products
 * ("Products") and services ("Installation & care"). Only placement changes.
 */
const LEGACY_PLACEMENT: Readonly<Record<string, string>> = {
  'decorative-pavers': 'concrete-pavers',
  'natural-stone-paving': 'natural-stone-pavers',
  'driveway-paving': 'interlocking-pavers',
  'garden-pathways': 'stepping-stones',
  'patio-paving': 'patio-garden-slabs',
  'outdoor-walkways': 'stepping-stones',
  borders: 'garden-borders-edging',
  edging: 'kerbstones-edging',
  'outdoor-decking': 'decking-outdoor-flooring',
  'paver-installation': 'interlocking-pavers',
  'paver-replacement': 'interlocking-pavers',
  'paver-repair': 'interlocking-pavers',
};

// -----------------------------------------------------------------------------------------------------
// Units
// -----------------------------------------------------------------------------------------------------

/** Units this import needs that the reference seed does not create (added only when missing). */
export const PAVER_UNITS: ReadonlyArray<{ code: string; label: string; shortLabel: string; dimension: UnitDimension; sortOrder: number }> = [
  { code: 'PER_TON', label: 'Per ton', shortLabel: 'ton', dimension: 'WEIGHT', sortOrder: 15 },
  { code: 'PER_LITRE', label: 'Per litre', shortLabel: 'litre', dimension: 'VOLUME', sortOrder: 16 },
  { code: 'PER_PACK', label: 'Per pack', shortLabel: 'pack', dimension: 'COUNT', sortOrder: 17 },
  { code: 'PER_SET', label: 'Per set', shortLabel: 'set', dimension: 'COUNT', sortOrder: 18 },
  { code: 'PER_ROLL', label: 'Per roll', shortLabel: 'roll', dimension: 'COUNT', sortOrder: 19 },
];

/**
 * Free-text unit → unit code. Composite units ("per sq ft / per job") use the FIRST alternative (all of them
 * are quote-only lines); a qualifier in brackets stays visible in the "Unit" spec line. Containers are sold
 * by the piece ("per 600 ml sausage", "per 5 kg can", "per 13 ft length").
 */
const UNIT_TEXT: Readonly<Record<string, string>> = {
  'per sq ft': 'PER_SQ_FT',
  'per sq m': 'PER_SQ_M',
  'per running ft': 'PER_RUNNING_FT',
  'per piece': 'PER_PIECE',
  'per job': 'PER_PROJECT',
  'per visit': 'PER_VISIT',
  'per kg': 'PER_KG',
  'per cu ft': 'PER_CUBIC_FT',
  'per cft': 'PER_CUBIC_FT',
  'per cubic ft': 'PER_CUBIC_FT',
  'per bag': 'PER_BAG',
  'per 25 kg bag': 'PER_BAG',
  'per litre': 'PER_LITRE',
  'per ton': 'PER_TON',
  'per pack': 'PER_PACK',
  'per pack of 100': 'PER_PACK',
  'per set of 3': 'PER_SET',
  'per roll': 'PER_ROLL',
  'per 600 ml sausage': 'PER_PIECE',
  'per 5 kg can': 'PER_PIECE',
  'per 13 ft length': 'PER_PIECE',
};

/** Lines without a unit (all quote-only): the most natural unit. Products default to PER_PIECE. */
const NO_UNIT_SERVICES: Readonly<Record<string, string>> = {
  'kerbstones-edging--kerb-cutting': 'PER_PIECE',
  'kerbstones-edging--kerb-levelling': 'PER_RUNNING_FT',
  'kerbstones-edging--kerb-alignment': 'PER_RUNNING_FT',
  'kerbstones-edging--kerb-replacement': 'PER_RUNNING_FT',
  'kerbstones-edging--kerb-repair': 'PER_PROJECT',
  'kerbstones-edging--kerb-removal-refitting': 'PER_RUNNING_FT',
  'stepping-stones--garden-pathway-design': 'PER_PROJECT',
  'stepping-stones--stepping-stone-installation': 'PER_PIECE',
  'stepping-stones--stone-spacing-alignment': 'PER_PIECE',
  'stepping-stones--stone-levelling': 'PER_PIECE',
  'stepping-stones--stone-replacement': 'PER_PIECE',
  'stepping-stones--stone-cleaning': 'PER_PROJECT',
  'stepping-stones--pathway-renovation': 'PER_PROJECT',
};

/** The unit code a catalogue line is priced in (throws on a unit text nobody has decided on yet). */
export function unitCodeFor(entry: Pick<PaverEntry, 'key' | 'kind' | 'unit'>): string {
  if (entry.unit === null || entry.unit.trim() === '') {
    if (entry.kind === 'product' || entry.kind === 'accessory') return 'PER_PIECE';
    return NO_UNIT_SERVICES[entry.key] ?? 'PER_PROJECT';
  }
  const first = entry.unit.toLowerCase().replace(/\(.*?\)/g, '').split(' / ')[0]!.replace(/\s+/g, ' ').trim();
  const code = UNIT_TEXT[first];
  if (!code) throw new Error(`Pavers ${entry.key}: unknown unit "${entry.unit}" - add it to UNIT_TEXT in prisma/seed-pavers.ts`);
  return code;
}

// -----------------------------------------------------------------------------------------------------
// Customer-facing text
// -----------------------------------------------------------------------------------------------------

/** Specs that named a seller / brand or a city of a source listing - customers see a neutral spec instead. */
const SPEC_OVERRIDES: Readonly<Record<string, string>> = {
  'retaining-wall-blocks--boundary-wall-landscaping-blocks': 'Precast concrete boundary-wall plank 2" x 8" x 8 ft, grey',
  'garden-borders-edging--concrete-garden-edging': 'Precast concrete edge stone 300 x 150 x 50 mm, grey',
  'garden-borders-edging--straight-concrete-edging': 'Precast concrete edge stone 300 x 150 x 50 mm, grey',
  'garden-borders-edging--timber-garden-edging': 'Wooden garden fence/border panel 152 x 48 cm',
  'garden-borders-edging--wooden-garden-borders': 'Wooden garden fence/border panel 152 x 48 cm',
  'gravel-decorative-stones--gravel-supply': 'Supply and delivery of crush/gravel by dumper',
  'interlocking-pavers--city-pavers': 'City paver (8x4 in, ~2.5 kg), red/grey',
  'hard-landscaping-accessories--tile-grout': 'Cementitious tile grout, 1 kg pouch',
  'hard-landscaping-accessories--ground-separation-membrane': 'Driveway/road separation fabric, 13 x 115 ft roll',
  'hard-landscaping-accessories--paver-cutting-discs': 'Tile/marble/granite cutting disc, 4 in',
  'hard-landscaping-accessories--stone-sealers': 'Polymer-based marble & granite sealer, 5 kg can',
  'hard-landscaping-accessories--surface-cleaning-products': 'Tile/stone cleaner, 1 kg',
  'hard-landscaping-accessories--paver-repair-materials': 'Polymer-modified repair mortar, 25 kg bag',
};

/** Minimums / charges the research sources state, phrased for customers (minOrderQty itself stays 1). */
const MINIMUM_NOTES: Readonly<Record<string, string>> = {
  'interlocking-pavers--i-shape-pavers': 'Usually supplied from 100 sq ft upwards.',
  'interlocking-pavers--roman-classic-pavers': 'Usually supplied from 200 sq ft upwards.',
  'kerbstones-edging--concrete-road-kerbs': 'Factory supply usually starts at a few hundred pieces - ask us for smaller quantities.',
  'kerbstones-edging--straight-kerbstones': 'Factory supply usually starts at a few hundred pieces - ask us for smaller quantities.',
  'kerbstones-edging--heavy-duty-kerbstones': 'Factory supply usually starts at a few hundred pieces - ask us for smaller quantities.',
  'kerbstones-edging--precast-concrete-kerbs': 'Factory supply usually starts at a few hundred pieces - ask us for smaller quantities.',
  'kerbstones-edging--garden-kerbstones': 'Factory supply usually has a minimum quantity - ask us for smaller quantities.',
  'gravel-decorative-stones--gravel-supply': 'Bulk delivery is by dumper (about 950-1,000 cu ft per load); small garden quantities cost more per cu ft - ask for a quote.',
  'natural-stone-pavers--stone-grouting': 'A standalone re-grouting job may carry a minimum charge.',
  'outdoor-floor-tiles--tile-grouting': 'A standalone re-grouting job may carry a minimum charge.',
};

const BASIS_SPEC: Readonly<Record<PaverEntry['basis'], string>> = {
  material: 'Material only',
  labour: 'Labour only',
  'supply+install': 'Supply and install',
  quote: 'Get quote on WhatsApp',
};

function basisLine(entry: PaverEntry, isService: boolean): string {
  switch (entry.basis) {
    case 'material':
      return isService ? 'Supply and delivery to your site - spreading or laying is a separate service.' : 'Material only - laying is a separate service.';
    case 'labour':
      return 'Labour only - materials are charged separately.';
    case 'supply+install':
      return 'Supplied and installed by the Poday Wala team.';
    case 'quote':
      return isService
        ? 'Get a quote on WhatsApp - tell us your size and site details and we send you the price.'
        : 'Get a quote on WhatsApp - tell us the size and quantity you need and we send you the price.';
  }
}

const rupees = (value: number): string => `Rs ${value.toLocaleString('en-US')}`;

function sentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed === '') return '';
  const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

function customerSpec(entry: PaverEntry): string {
  return (SPEC_OVERRIDES[entry.key] ?? entry.spec ?? '').trim();
}

/** Price per sq m for a priced per-sq-ft line (catalogue figure, else computed). */
function pricePerSqM(entry: PaverEntry, unitCode: string): number | null {
  if (unitCode !== 'PER_SQ_FT' || entry.quoteOnly || entry.price === null) return null;
  return entry.pricePerSqM ?? Math.round(entry.price * SQ_M_PER_SQ_FT);
}

/** "Per piece (2 ft panel)", "Per sq ft or per job"; the mapped unit label when the line has no unit. */
function unitText(entry: PaverEntry, unitLabel: string): string {
  if (!entry.unit) return unitLabel;
  const text = entry.unit.replace(/\s*\(calculated from roll price\)/i, '').replace(/ \/ /g, ' or ').trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function isPriced(entry: PaverEntry): entry is PaverEntry & { price: number } {
  return !entry.quoteOnly && entry.price !== null;
}

export function describeEntry(entry: PaverEntry, unitCode: string, unitLabel: string): { description: string; specs: Array<{ key: string; value: string }> } {
  const isService = entry.kind === 'service' || entry.kind === 'pattern';
  const spec = customerSpec(entry);
  const perSqM = pricePerSqM(entry, unitCode);
  const lines = [sentence(spec), basisLine(entry, isService)];
  if (perSqM !== null) lines.push(`≈ ${rupees(perSqM)} per sq m.`);
  if (MINIMUM_NOTES[entry.key]) lines.push(MINIMUM_NOTES[entry.key]!);
  if (isPriced(entry)) {
    lines.push(
      isService
        ? 'Indicative price based on current online market rates in Pakistan - the final price is in your quotation after we see the site.'
        : 'Price based on current online market rates in Pakistan.',
    );
  }
  const specs: Array<{ key: string; value: string }> = [];
  if (spec) specs.push({ key: 'Spec', value: spec.slice(0, 200) });
  specs.push({ key: 'Unit', value: unitText(entry, unitLabel).slice(0, 200) });
  specs.push({ key: 'Basis', value: BASIS_SPEC[entry.basis] });
  if (perSqM !== null) specs.push({ key: 'Price per sq m', value: `≈ ${rupees(perSqM)}` });
  return { description: lines.filter((line) => line !== '').join('\n\n'), specs };
}

/** Admin-only research text (AdminNote body / RateCard.notes). Never shown to customers. */
export function researchText(entry: PaverEntry, maxLength: number): string | null {
  if (entry.marketPrice === null && entry.sources.length === 0 && !entry.notes) return null;
  const parts: string[] = [];
  if (entry.marketPrice !== null) {
    const range = entry.marketLow != null && entry.marketHigh != null ? ` (range ${rupees(Math.round(entry.marketLow))}-${rupees(Math.round(entry.marketHigh))})` : '';
    parts.push(`Online market price ${rupees(entry.marketPrice)} ${entry.unit ?? ''}${range}; selling price ${entry.price === null ? 'on quotation' : rupees(entry.price)} (market x 1.5). Confidence: ${entry.confidence ?? 'n/a'}.`);
  } else {
    parts.push('No reliable online price found - price on quotation.');
  }
  if (entry.notes) parts.push(`Notes: ${entry.notes}`);
  if (entry.sources.length > 0) {
    parts.push(
      `Sources: ${entry.sources
        .map((source) => `${source.publisher ?? 'source'}: ${source.pricePKR ?? '?'} ${source.unit ?? ''} (${source.date ?? 'n/d'}) ${source.url}`.replace(/\s+/g, ' '))
        .join(' | ')}`,
    );
  }
  const text = parts.join('\n');
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

/** Rate card key of a service (lowercase snake_case, ≤ 60 chars - admin/rate-cards.ts). */
export function rateCardKey(entryKey: string): string {
  return `pv_${entryKey.replace(/[^a-z0-9]+/g, '_')}`.slice(0, 60).replace(/_+$/, '');
}

/** Display names: a name used in more than one section gets the section in brackets. */
function displayNames(entries: readonly PaverEntry[]): Map<string, string> {
  const count = new Map<string, number>();
  for (const entry of entries) count.set(entry.name.toLowerCase(), (count.get(entry.name.toLowerCase()) ?? 0) + 1);
  return new Map(entries.map((entry) => [entry.key, (count.get(entry.name.toLowerCase()) ?? 0) > 1 ? `${entry.name} (${entry.sectionName})` : entry.name]));
}

function validate(entries: readonly PaverEntry[]): void {
  const keys = new Set<string>();
  for (const entry of entries) {
    if (keys.has(entry.key)) throw new Error(`Pavers ${entry.key}: listed twice`);
    keys.add(entry.key);
    if (!(entry.subsectionName in SUBSECTIONS)) throw new Error(`Pavers ${entry.key}: unknown sub-section ${entry.subsectionName}`);
    if (!['product', 'accessory', 'pattern', 'service'].includes(entry.kind)) throw new Error(`Pavers ${entry.key}: unknown kind ${entry.kind}`);
    if (!entry.quoteOnly && (entry.price === null || !Number.isInteger(entry.price) || entry.price <= 0)) throw new Error(`Pavers ${entry.key}: invalid price`);
    unitCodeFor(entry);
  }
}

// -----------------------------------------------------------------------------------------------------
// Import
// -----------------------------------------------------------------------------------------------------

export interface PaversSummary {
  unitsAdded: string[];
  sections: number;
  subSections: number;
  products: { created: number; updated: number; priced: number; quoteOnly: number; deactivated: number };
  services: { created: number; updated: number; priced: number; quoteOnly: number; deactivated: number };
  rateCards: { created: number; updated: number; deactivated: number };
  researchNotes: { created: number; updated: number };
  legacyMoved: { products: number; services: number };
  legacyHidden: string[];
  legacyStillVisible: string[];
  unitCounts: Record<string, number>;
  /** Pixabay photos attached to products / services that had none (only with options.photos). */
  photos: { products: number; services: number };
}

async function ensureUnits(db: Db): Promise<{ added: string[]; byCode: Map<string, { id: string; label: string }> }> {
  const existing = new Set((await db.unit.findMany({ select: { code: true } })).map((unit) => unit.code));
  const missing = PAVER_UNITS.filter((unit) => !existing.has(unit.code));
  if (missing.length > 0) await db.unit.createMany({ data: missing.map((unit) => ({ ...unit })), skipDuplicates: true });
  const units = await db.unit.findMany({ select: { id: true, code: true, label: true } });
  return { added: missing.map((unit) => unit.code), byCode: new Map(units.map((unit) => [unit.code, { id: unit.id, label: unit.label }])) };
}

interface Tree {
  sectionIds: Map<string, string>;
  /** `${section}:${subsectionName}` → id */
  subIds: Map<string, string>;
  subSectionCount: number;
}

async function applyTree(db: Db, categoryId: string, entries: readonly PaverEntry[]): Promise<Tree> {
  const sections: Array<{ slug: string; name: string; subs: Set<PaverEntry['subsectionName']> }> = [];
  for (const entry of entries) {
    let section = sections.find((row) => row.slug === entry.section);
    if (!section) {
      section = { slug: entry.section, name: entry.sectionName, subs: new Set() };
      sections.push(section);
    }
    section.subs.add(entry.subsectionName);
  }
  const upsert = async (slug: string, data: { name: string; kind: CatalogKind; sortOrder: number; parentId: string | null; icon: string | null }): Promise<string> => {
    const row = await db.subcategory.upsert({
      where: { categoryId_slug: { categoryId, slug } },
      create: { categoryId, slug, ...data, active: true },
      update: { ...data, active: true },
      select: { id: true },
    });
    return row.id;
  };
  const tree: Tree = { sectionIds: new Map(), subIds: new Map(), subSectionCount: 0 };
  for (const [index, section] of sections.entries()) {
    const hasServices = section.subs.has('Laying patterns') || section.subs.has('Installation & care');
    const hasProducts = section.subs.has('Products');
    const kind: CatalogKind = hasProducts && hasServices ? 'BOTH' : hasProducts ? 'PRODUCT' : 'SERVICE';
    const sectionId = await upsert(section.slug, { name: section.name, kind, sortOrder: index + 1, parentId: null, icon: SECTION_ICONS[section.slug] ?? null });
    tree.sectionIds.set(section.slug, sectionId);
    for (const name of Object.keys(SUBSECTIONS) as Array<PaverEntry['subsectionName']>) {
      if (!section.subs.has(name)) continue;
      const sub = SUBSECTIONS[name];
      const id = await upsert(`${section.slug}-${sub.suffix}`, { name, kind: sub.kind, sortOrder: sub.sortOrder, parentId: sectionId, icon: null });
      tree.subIds.set(`${section.slug}:${name}`, id);
      tree.subSectionCount += 1;
    }
  }
  return tree;
}

/** Moves items off legacy subcategories / bare sections into the new sub-sections, then hides empty legacy rows. */
async function tidyLegacy(db: Db, categoryId: string, tree: Tree, summary: PaversSummary): Promise<void> {
  const ours = new Set([...tree.sectionIds.values(), ...tree.subIds.values()]);
  const rows = await db.subcategory.findMany({ where: { categoryId }, select: { id: true, slug: true, parentId: true, sortOrder: true, active: true } });
  const targetOf = (section: string) => ({
    products: tree.subIds.get(`${section}:Products`) ?? null,
    services: tree.subIds.get(`${section}:Installation & care`) ?? tree.subIds.get(`${section}:Laying patterns`) ?? null,
  });
  for (const row of rows) {
    // Items sitting directly on one of the 12 sections (old data) go to its sub-sections; legacy rows by the table.
    const section = tree.sectionIds.get(row.slug) === row.id ? row.slug : ours.has(row.id) ? null : (LEGACY_PLACEMENT[row.slug] ?? null);
    if (!section) continue;
    const target = targetOf(section);
    if (target.products) {
      summary.legacyMoved.products += (await db.product.updateMany({ where: { subcategoryId: row.id }, data: { subcategoryId: target.products } })).count;
    }
    if (target.services) {
      summary.legacyMoved.services += (await db.service.updateMany({ where: { subcategoryId: row.id }, data: { subcategoryId: target.services } })).count;
    }
  }
  for (const row of rows) {
    if (ours.has(row.id) || row.parentId !== null) continue;
    const [products, services] = await Promise.all([db.product.count({ where: { subcategoryId: row.id } }), db.service.count({ where: { subcategoryId: row.id } })]);
    const empty = products === 0 && services === 0;
    const data: { active?: boolean; sortOrder?: number } = {};
    if (row.sortOrder < LEGACY_SORT_OFFSET) data.sortOrder = row.sortOrder + LEGACY_SORT_OFFSET;
    if (empty && row.active) {
      data.active = false;
      summary.legacyHidden.push(row.slug);
    }
    if (!empty && row.active) summary.legacyStillVisible.push(row.slug);
    if (Object.keys(data).length > 0) await db.subcategory.update({ where: { id: row.id }, data });
  }
}

export async function seedPavers(
  db: PrismaClientInstance = prisma,
  /** categorySlug: the same importer fills Outdoor Tiling & Flooring from tiling-catalog.json (owner decision 2026-11-26). */
  options: { catalogFile?: string; photos?: boolean; categorySlug?: string } = {},
): Promise<PaversSummary> {
  const entries = JSON.parse(await readFile(options.catalogFile ?? DEFAULT_FILE, 'utf8')) as PaverEntry[];
  validate(entries);
  const categorySlug = options.categorySlug ?? PAVERS_CATEGORY;
  const category = await db.category.findUnique({ where: { slug: categorySlug }, select: { id: true } });
  if (!category) throw new Error(`Catalogue import: category ${categorySlug} not found - run the reference seed first`);
  const categoryId = category.id;
  const house = await ensureHouse(db);
  const units = await ensureUnits(db);
  const photos = options.photos ? await loadPixabayManifest() : {};
  /** The Pixabay photo of a catalogue line as a new PUBLIC PRODUCT_IMAGE upload, or null when it has none. */
  const uploadPhoto = async (key: string): Promise<string | null> => {
    const file = pixabayPhotoFile(key, photos);
    if (!file) return null;
    return (await saveUpload({ ownerUserId: house.userId, kind: 'PRODUCT_IMAGE', visibility: 'PUBLIC', buffer: await readFile(file) })).id;
  };

  const summary: PaversSummary = {
    unitsAdded: units.added,
    sections: 0,
    subSections: 0,
    products: { created: 0, updated: 0, priced: 0, quoteOnly: 0, deactivated: 0 },
    services: { created: 0, updated: 0, priced: 0, quoteOnly: 0, deactivated: 0 },
    rateCards: { created: 0, updated: 0, deactivated: 0 },
    researchNotes: { created: 0, updated: 0 },
    legacyMoved: { products: 0, services: 0 },
    legacyHidden: [],
    legacyStillVisible: [],
    unitCounts: {},
    photos: { products: 0, services: 0 },
  };

  const tree = await applyTree(db, categoryId, entries);
  summary.sections = tree.sectionIds.size;
  summary.subSections = tree.subSectionCount;
  const names = displayNames(entries);

  const productSlugs = new Set<string>();
  const serviceSlugs = new Set<string>();
  let serviceIndex = 0;
  for (const entry of entries) {
    const unitCode = unitCodeFor(entry);
    const unit = units.byCode.get(unitCode);
    if (!unit) throw new Error(`Pavers ${entry.key}: unit ${unitCode} is missing in the database`);
    summary.unitCounts[unitCode] = (summary.unitCounts[unitCode] ?? 0) + 1;
    const subcategoryId = tree.subIds.get(`${entry.section}:${entry.subsectionName}`)!;
    const slug = slugify(entry.key);
    const name = names.get(entry.key)!;
    const { description, specs } = describeEntry(entry, unitCode, unit.label);
    const priced = isPriced(entry);

    if (entry.kind === 'product' || entry.kind === 'accessory') {
      productSlugs.add(slug);
      const data = {
        categoryId,
        subcategoryId,
        name,
        description,
        specs,
        unitId: unit.id,
        price: priced ? entry.price! : 0,
        quoteOnly: !priced,
        trackInventory: false,
        minOrderQty: 1,
        stepQty: 1,
        status: 'ACTIVE' as const,
        deliveryChargeType: 'SUPPLIER_AREA_FEE' as const,
        leadTimeDays: 3,
      };
      const existing = await db.product.findUnique({ where: { supplierId_slug: { supplierId: house.storeId, slug } }, select: { id: true } });
      const product = existing
        ? await db.product.update({ where: { id: existing.id }, data, select: { id: true } })
        : await db.product.create({ data: { ...data, supplierId: house.storeId, slug }, select: { id: true } });
      summary.products[existing ? 'updated' : 'created'] += 1;
      summary.products[priced ? 'priced' : 'quoteOnly'] += 1;

      if (options.photos && (await db.productImage.count({ where: { productId: product.id } })) === 0) {
        const mediaId = await uploadPhoto(entry.key);
        if (mediaId) {
          await db.productImage.create({ data: { productId: product.id, mediaId, sortOrder: 0, alt: name } });
          summary.photos.products += 1;
        }
      }

      const research = researchText(entry, 4000);
      if (research) {
        const body = `${RESEARCH_NOTE_MARKER} (staff only)\n${research}`;
        const note = await db.adminNote.findFirst({ where: { entityType: 'Product', entityId: product.id, body: { startsWith: RESEARCH_NOTE_MARKER } }, select: { id: true, body: true } });
        if (!note) {
          await db.adminNote.create({ data: { entityType: 'Product', entityId: product.id, authorUserId: house.userId, body } });
          summary.researchNotes.created += 1;
        } else if (note.body !== body) {
          await db.adminNote.update({ where: { id: note.id }, data: { body } });
          summary.researchNotes.updated += 1;
        }
      }
      continue;
    }

    // Services (patterns are laying services).
    serviceSlugs.add(slug);
    serviceIndex += 1;
    const data = { categoryId, subcategoryId, name, description: description.slice(0, 2000), defaultUnitId: unit.id, active: true, sortOrder: SERVICE_SORT_BASE + serviceIndex };
    const existing = await db.service.findUnique({ where: { slug }, select: { id: true, categoryId: true, imageMediaId: true } });
    if (existing && existing.categoryId !== categoryId) throw new Error(`Pavers ${entry.key}: service slug ${slug} is used by another category`);
    const service = existing
      ? await db.service.update({ where: { id: existing.id }, data, select: { id: true } })
      : await db.service.create({ data: { ...data, slug }, select: { id: true } });
    summary.services[existing ? 'updated' : 'created'] += 1;
    summary.services[priced ? 'priced' : 'quoteOnly'] += 1;
    if (options.photos && !existing?.imageMediaId) {
      const mediaId = await uploadPhoto(entry.key);
      if (mediaId) {
        await db.service.update({ where: { id: service.id }, data: { imageMediaId: mediaId } });
        summary.photos.services += 1;
      }
    }

    const key = rateCardKey(entry.key);
    const cards = await db.rateCard.findMany({ where: { serviceId: service.id, key, cityId: null }, orderBy: { createdAt: 'asc' }, select: { id: true, active: true } });
    if (priced) {
      const cardData = {
        label: name.slice(0, 120),
        categoryId,
        unitId: unit.id,
        rate: entry.price!,
        minCharge: null,
        notes: researchText(entry, 1000),
        source: 'ADMIN' as const,
        active: true,
      };
      const [first, ...extra] = cards;
      if (first) {
        await db.rateCard.update({ where: { id: first.id }, data: cardData });
        summary.rateCards.updated += 1;
      } else {
        await db.rateCard.create({ data: { ...cardData, key, serviceId: service.id, cityId: null } });
        summary.rateCards.created += 1;
      }
      const stale = extra.filter((card) => card.active).map((card) => card.id);
      if (stale.length > 0) summary.rateCards.deactivated += (await db.rateCard.updateMany({ where: { id: { in: stale } }, data: { active: false } })).count;
    } else {
      // Quote-only: no active card of ours → "Price on quotation".
      const active = cards.filter((card) => card.active).map((card) => card.id);
      if (active.length > 0) summary.rateCards.deactivated += (await db.rateCard.updateMany({ where: { id: { in: active } }, data: { active: false } })).count;
    }
  }

  // Lines this importer created earlier but no longer in the file: switch off (never delete).
  const ourSubIds = [...tree.subIds.values()];
  const sectionPrefixes = [...tree.sectionIds.keys()].map((section) => `${section}-`);
  const goneProducts = (
    await db.product.findMany({ where: { supplierId: house.storeId, subcategoryId: { in: ourSubIds }, isDemo: false, status: 'ACTIVE' }, select: { id: true, slug: true } })
  ).filter((row) => !productSlugs.has(row.slug) && sectionPrefixes.some((prefix) => row.slug.startsWith(prefix)));
  if (goneProducts.length > 0) {
    summary.products.deactivated = (await db.product.updateMany({ where: { id: { in: goneProducts.map((row) => row.id) } }, data: { status: 'INACTIVE' } })).count;
  }
  const goneServices = (
    await db.service.findMany({ where: { categoryId, subcategoryId: { in: ourSubIds }, active: true }, select: { id: true, slug: true } })
  ).filter((row) => !serviceSlugs.has(row.slug) && sectionPrefixes.some((prefix) => row.slug.startsWith(prefix)));
  if (goneServices.length > 0) {
    const ids = goneServices.map((row) => row.id);
    summary.services.deactivated = (await db.service.updateMany({ where: { id: { in: ids } }, data: { active: false } })).count;
    summary.rateCards.deactivated += (await db.rateCard.updateMany({ where: { serviceId: { in: ids }, key: { startsWith: 'pv_' }, active: true }, data: { active: false } })).count;
  }

  await tidyLegacy(db, categoryId, tree, summary);
  return summary;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  seedPavers(prisma, { photos: true })
    .then((summary) => {
      logger.info(summary, 'Pavers catalogue imported');
      return prisma.$disconnect();
    })
    .catch(async (error: unknown) => {
      logger.error({ err: error }, 'Pavers catalogue import failed');
      await prisma.$disconnect();
      process.exit(1);
    });
}
