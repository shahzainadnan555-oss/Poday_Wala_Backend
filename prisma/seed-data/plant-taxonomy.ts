/**
 * Plant catalogue tree (owner request 2026-11-22) - OWNER: CATALOG. Source of truth: docs/plant-taxonomy.json;
 * {@link PLANT_TAXONOMY} is an embedded copy so production seeds (bundled into dist/seed.js) do not need the
 * docs folder. tests/taxonomy checks that both stay identical.
 *
 *   Level 1  Category "Plants & Soft Landscaping" (plants-soft-landscaping)
 *   Level 2  sections   - Subcategory rows with parentId null  (Indoor plants, Flowering plants, …)
 *   Level 3  sub-sections - Subcategory rows with parentId = the section (Roses, Jasmines & fragrant flowers, …)
 *
 * {@link applyPlantTaxonomy} is idempotent: it upserts every section and sub-section (sections first, in file
 * order, then the category's other - legacy, non-plant - subcategories such as soil, pots and services), sets
 * parentId, and hides superseded legacy plant sections while nothing references them. It never deletes rows.
 */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { Prisma, type Db } from '../../src/lib/db';

export interface TaxonomyNode {
  slug: string;
  name: string;
}

export interface TaxonomySection extends TaxonomyNode {
  children: TaxonomyNode[];
}

export interface PlantTaxonomy {
  /** Category slug (plants-soft-landscaping). */
  category: string;
  sections: TaxonomySection[];
  /** Colour palette names (src/modules/suppliers/colors.ts has the swatch hex values). */
  colors: string[];
}

/** Embedded copy of docs/plant-taxonomy.json (keep identical - tests/taxonomy compares them). */
export const PLANT_TAXONOMY: PlantTaxonomy = {
  category: 'plants-soft-landscaping',
  sections: [
    {
      slug: 'indoor-plants',
      name: 'Indoor plants',
      children: [
        { slug: 'indoor-low-light', name: 'Low-light plants' },
        { slug: 'indoor-air-purifying', name: 'Air-purifying plants' },
        { slug: 'indoor-hanging-trailing', name: 'Hanging & trailing plants' },
        { slug: 'indoor-large-floor', name: 'Large floor plants' },
        { slug: 'indoor-tabletop', name: 'Tabletop & desk plants' },
        { slug: 'indoor-foliage', name: 'Colourful foliage plants' },
      ],
    },
    {
      slug: 'flowering-plants',
      name: 'Flowering plants',
      children: [
        { slug: 'roses', name: 'Roses' },
        { slug: 'jasmines-fragrant', name: 'Jasmines & fragrant flowers' },
        { slug: 'winter-seasonal-flowers', name: 'Winter seasonal flowers' },
        { slug: 'summer-seasonal-flowers', name: 'Summer seasonal flowers' },
        { slug: 'flowering-shrubs', name: 'Flowering shrubs' },
        { slug: 'flowering-indoor', name: 'Indoor flowering plants' },
      ],
    },
    {
      slug: 'fruit-plants',
      name: 'Fruit plants',
      children: [
        { slug: 'citrus-plants', name: 'Citrus plants' },
        { slug: 'mango-plants', name: 'Mango plants' },
        { slug: 'tropical-fruit-plants', name: 'Tropical fruit plants' },
        { slug: 'temperate-fruit-plants', name: 'Stone & temperate fruit plants' },
        { slug: 'berries-vines', name: 'Berries & vines' },
        { slug: 'nut-dry-fruit-plants', name: 'Nut & dry-fruit plants' },
      ],
    },
    {
      slug: 'vegetable-plants',
      name: 'Vegetable plants',
      children: [
        { slug: 'leafy-vegetables', name: 'Leafy vegetables' },
        { slug: 'fruiting-vegetables', name: 'Fruiting vegetables' },
        { slug: 'root-vegetables', name: 'Root vegetables' },
        { slug: 'gourds-beans', name: 'Gourds, beans & climbers' },
      ],
    },
    {
      slug: 'herb-plants',
      name: 'Herbs',
      children: [
        { slug: 'culinary-herbs', name: 'Kitchen herbs' },
        { slug: 'medicinal-herbs', name: 'Medicinal herbs' },
        { slug: 'aromatic-herbs', name: 'Aromatic herbs' },
      ],
    },
    {
      slug: 'trees',
      name: 'Trees',
      children: [
        { slug: 'shade-trees', name: 'Shade trees' },
        { slug: 'flowering-trees', name: 'Flowering trees' },
        { slug: 'evergreen-conifers', name: 'Evergreens & conifers' },
        { slug: 'avenue-boundary-trees', name: 'Avenue & boundary trees' },
      ],
    },
    {
      slug: 'palms',
      name: 'Palms',
      children: [
        { slug: 'indoor-palms', name: 'Indoor palms' },
        { slug: 'outdoor-palms', name: 'Outdoor palms' },
        { slug: 'cycads', name: 'Cycads' },
      ],
    },
    {
      slug: 'succulents-cacti',
      name: 'Succulents & cacti',
      children: [
        { slug: 'succulents', name: 'Succulents' },
        { slug: 'cacti', name: 'Cacti' },
        { slug: 'euphorbias-caudex', name: 'Euphorbias & caudex plants' },
      ],
    },
    {
      slug: 'climbers-creepers',
      name: 'Climbers & creepers',
      children: [
        { slug: 'flowering-climbers', name: 'Flowering climbers' },
        { slug: 'foliage-climbers', name: 'Foliage climbers & creepers' },
      ],
    },
    {
      slug: 'hedges',
      name: 'Hedges & shrubs',
      children: [
        { slug: 'flowering-hedges', name: 'Flowering hedges' },
        { slug: 'foliage-hedges', name: 'Foliage hedges & shrubs' },
        { slug: 'topiary', name: 'Topiary' },
      ],
    },
    { slug: 'bonsai', name: 'Bonsai', children: [] },
    {
      slug: 'aquatic-plants',
      name: 'Aquatic plants',
      children: [
        { slug: 'water-lilies-lotus', name: 'Water lilies & lotus' },
        { slug: 'pond-aquarium-plants', name: 'Pond & aquarium plants' },
      ],
    },
    {
      slug: 'grass-ground-covers',
      name: 'Grass & ground covers',
      children: [
        { slug: 'lawn-grass-plants', name: 'Lawn grass' },
        { slug: 'ground-covers', name: 'Ground covers' },
      ],
    },
    { slug: 'bulbs-tubers', name: 'Bulbs & tubers', children: [] },
    {
      slug: 'seeds',
      name: 'Seeds',
      children: [
        { slug: 'flower-seeds', name: 'Flower seeds' },
        { slug: 'vegetable-seeds', name: 'Vegetable seeds' },
        { slug: 'herb-seeds', name: 'Herb seeds' },
        { slug: 'fruit-tree-seeds', name: 'Fruit & tree seeds' },
        { slug: 'lawn-seeds', name: 'Lawn grass seeds' },
      ],
    },
  ],
  colors: ['Red', 'Pink', 'White', 'Yellow', 'Orange', 'Purple', 'Lavender', 'Blue', 'Peach', 'Maroon', 'Magenta', 'Mixed', 'Green', 'Variegated', 'Black'],
};

/** lucide icon per section (app section tiles). */
export const SECTION_ICONS: Readonly<Record<string, string>> = {
  'indoor-plants': 'plant-pot',
  'flowering-plants': 'flower-2',
  'fruit-plants': 'apple',
  'vegetable-plants': 'carrot',
  'herb-plants': 'leafy-green',
  trees: 'tree-deciduous',
  palms: 'tree-palm',
  'succulents-cacti': 'sun',
  'climbers-creepers': 'leaf',
  hedges: 'shrub',
  bonsai: 'tree-pine',
  'aquatic-plants': 'waves',
  'grass-ground-covers': 'wheat',
  'bulbs-tubers': 'bean',
  seeds: 'sprout',
};

/**
 * Legacy plant sections replaced by the tree. They stay in the database (old products, services and rate
 * cards may reference them) but are hidden (active = false) while no product or service uses them.
 */
export const SUPERSEDED_PLANT_SECTIONS: readonly string[] = ['herbs-vegetables', 'outdoor-plants', 'decorative-plants', 'shrubs', 'hanging-plants'];

/** Legacy subcategory slugs the plant importer maps onto the new tree (old data keeps importing). */
export const LEGACY_PLANT_SLUG_ALIASES: Readonly<Record<string, string>> = {
  'herbs-vegetables': 'herb-plants',
  shrubs: 'hedges',
  'hanging-plants': 'indoor-hanging-trailing',
};

/** Non-taxonomy (legacy) level-2 subcategories of the category are listed after the plant sections. */
export const LEGACY_SORT_OFFSET = 100;

/** Throws on malformed taxonomy data (duplicate / empty slugs, a child slug equal to a section slug, …). */
export function validateTaxonomy(taxonomy: PlantTaxonomy): void {
  const seen = new Set<string>();
  const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  const check = (node: TaxonomyNode, where: string) => {
    if (typeof node.slug !== 'string' || !slugPattern.test(node.slug)) throw new Error(`Plant taxonomy: invalid slug at ${where}`);
    if (typeof node.name !== 'string' || node.name.trim() === '') throw new Error(`Plant taxonomy: ${node.slug} needs a name`);
    if (seen.has(node.slug)) throw new Error(`Plant taxonomy: slug ${node.slug} is used twice`);
    seen.add(node.slug);
  };
  if (!taxonomy.category) throw new Error('Plant taxonomy: category slug missing');
  taxonomy.sections.forEach((section, index) => {
    check(section, `sections[${index}]`);
    if (!Array.isArray(section.children)) throw new Error(`Plant taxonomy: ${section.slug}.children must be a list`);
    section.children.forEach((child, childIndex) => check(child, `${section.slug}.children[${childIndex}]`));
  });
}

/**
 * docs/plant-taxonomy.json when it is available (development checkout), else the embedded copy. The file is
 * validated before use.
 */
export async function loadPlantTaxonomy(): Promise<PlantTaxonomy> {
  const candidates = [resolve(process.cwd(), '..', 'docs', 'plant-taxonomy.json'), resolve(process.cwd(), 'docs', 'plant-taxonomy.json')];
  const file = candidates.find((path) => existsSync(path));
  if (!file) return PLANT_TAXONOMY;
  const parsed = JSON.parse(await readFile(file, 'utf8')) as PlantTaxonomy;
  const taxonomy: PlantTaxonomy = {
    category: parsed.category,
    sections: parsed.sections.map((section) => ({ slug: section.slug, name: section.name, children: (section.children ?? []).map((child) => ({ slug: child.slug, name: child.name })) })),
    colors: parsed.colors ?? [],
  };
  validateTaxonomy(taxonomy);
  return taxonomy;
}

export interface TaxonomySummary {
  sectionsCreated: number;
  subSectionsCreated: number;
  updated: number;
  legacyReordered: number;
  hidden: string[];
  shown: string[];
}

/**
 * Upserts the plant tree into the category (idempotent; see module doc). New rows are PRODUCT subcategories;
 * existing rows keep their kind (e.g. "Hedges" stays BOTH because services may use it). Sections get
 * sortOrder 1…n in file order, sub-sections 1…m inside their section, and the category's other level-2
 * subcategories move behind them (sortOrder + {@link LEGACY_SORT_OFFSET}, once).
 */
export async function applyPlantTaxonomy(db: Db, taxonomy: PlantTaxonomy = PLANT_TAXONOMY): Promise<TaxonomySummary> {
  validateTaxonomy(taxonomy);
  const category = await db.category.findUnique({ where: { slug: taxonomy.category }, select: { id: true } });
  if (!category) throw new Error(`Plant taxonomy: category ${taxonomy.category} not found - run the reference seed first`);
  const categoryId = category.id;
  const summary: TaxonomySummary = { sectionsCreated: 0, subSectionsCreated: 0, updated: 0, legacyReordered: 0, hidden: [], shown: [] };

  const load = async () =>
    new Map(
      (
        await db.subcategory.findMany({
          where: { categoryId },
          select: { id: true, slug: true, name: true, sortOrder: true, parentId: true, icon: true, active: true },
        })
      ).map((row) => [row.slug, row]),
    );

  // 1. Sections, then 2. sub-sections (they need their section's id).
  let bySlug = await load();
  const newSections = taxonomy.sections
    .map((section, index) => ({ section, index }))
    .filter(({ section }) => !bySlug.has(section.slug));
  if (newSections.length > 0) {
    summary.sectionsCreated = (
      await db.subcategory.createMany({
        data: newSections.map(({ section, index }) => ({
          categoryId,
          slug: section.slug,
          name: section.name,
          kind: 'PRODUCT' as const,
          sortOrder: index + 1,
          icon: SECTION_ICONS[section.slug] ?? null,
        })),
        skipDuplicates: true,
      })
    ).count;
    bySlug = await load();
  }
  const newChildren = taxonomy.sections.flatMap((section) =>
    section.children
      .map((child, index) => ({ child, index, parentId: bySlug.get(section.slug)?.id ?? null }))
      .filter(({ child }) => !bySlug.has(child.slug)),
  );
  if (newChildren.length > 0) {
    summary.subSectionsCreated = (
      await db.subcategory.createMany({
        data: newChildren.map(({ child, index, parentId }) => ({ categoryId, slug: child.slug, name: child.name, kind: 'PRODUCT' as const, sortOrder: index + 1, parentId })),
        skipDuplicates: true,
      })
    ).count;
    bySlug = await load();
  }

  // 3. Bring existing rows in line (name, order, parent, icon, visible) - one statement for all changes.
  const wanted: Array<{ id: string; name: string; sortOrder: number; parentId: string | null; icon: string | null }> = [];
  taxonomy.sections.forEach((section, index) => {
    const row = bySlug.get(section.slug);
    if (!row) return;
    const target = { id: row.id, name: section.name, sortOrder: index + 1, parentId: null, icon: SECTION_ICONS[section.slug] ?? row.icon };
    if (row.name !== target.name || row.sortOrder !== target.sortOrder || row.parentId !== null || row.icon !== target.icon || !row.active) wanted.push(target);
    section.children.forEach((child, childIndex) => {
      const childRow = bySlug.get(child.slug);
      if (!childRow) return;
      const childTarget = { id: childRow.id, name: child.name, sortOrder: childIndex + 1, parentId: row.id, icon: childRow.icon };
      if (childRow.name !== childTarget.name || childRow.sortOrder !== childTarget.sortOrder || childRow.parentId !== row.id || !childRow.active) wanted.push(childTarget);
    });
  });
  if (wanted.length > 0) {
    const values = Prisma.join(
      wanted.map((row) => Prisma.sql`(${row.id}::uuid, ${row.name}::text, ${row.sortOrder}::int, ${row.parentId}::uuid, ${row.icon}::text)`),
    );
    summary.updated = await db.$executeRaw`
      UPDATE "Subcategory" AS s
         SET "name" = v.name, "sortOrder" = v.sort_order, "parentId" = v.parent_id, "icon" = v.icon, "active" = true, "updatedAt" = now()
        FROM (VALUES ${values}) AS v(id, name, sort_order, parent_id, icon)
       WHERE s.id = v.id`;
  }

  // 4. Legacy level-2 subcategories (soil, pots, services, superseded sections …) after the plant sections.
  const taxonomySlugs = taxonomy.sections.flatMap((section) => [section.slug, ...section.children.map((child) => child.slug)]);
  summary.legacyReordered = (
    await db.subcategory.updateMany({
      where: { categoryId, parentId: null, slug: { notIn: taxonomySlugs }, sortOrder: { lt: LEGACY_SORT_OFFSET } },
      data: { sortOrder: { increment: LEGACY_SORT_OFFSET } },
    })
  ).count;

  // 5. Superseded legacy sections: visible only while a product or service still uses them.
  const superseded = [...bySlug.values()].filter((row) => SUPERSEDED_PLANT_SECTIONS.includes(row.slug));
  if (superseded.length > 0) {
    const ids = superseded.map((row) => row.id);
    const [products, services] = await Promise.all([
      db.product.groupBy({ by: ['subcategoryId'], where: { subcategoryId: { in: ids } }, _count: { _all: true } }),
      db.service.groupBy({ by: ['subcategoryId'], where: { subcategoryId: { in: ids } }, _count: { _all: true } }),
    ]);
    const used = new Set([...products, ...services].map((row) => row.subcategoryId).filter((id): id is string => id !== null));
    const hide = superseded.filter((row) => row.active && !used.has(row.id));
    const show = superseded.filter((row) => !row.active && used.has(row.id));
    if (hide.length > 0) await db.subcategory.updateMany({ where: { id: { in: hide.map((row) => row.id) } }, data: { active: false } });
    if (show.length > 0) await db.subcategory.updateMany({ where: { id: { in: show.map((row) => row.id) } }, data: { active: true } });
    summary.hidden = hide.map((row) => row.slug);
    summary.shown = show.map((row) => row.slug);
  }
  return summary;
}
