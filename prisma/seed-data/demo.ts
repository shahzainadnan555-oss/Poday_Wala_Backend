/**
 * SAMPLE data for development / QA only (prisma/seed-demo.ts). Every product description starts with
 * "Sample listing for testing.", every sample person's name starts with "Sample", all rows are flagged isDemo
 * and rate cards use source DEMO. Prices are illustrative test values, NOT market quotes.
 *
 * Single-vendor: there are no sample suppliers or professionals. Sample products belong to the Poday Wala
 * house store; sample staff and crew members show the admin app's service workflow.
 */
import type { AdminPermission } from '../../src/lib/db';

/** Password of every sample account (development only - the demo seed refuses to run in production). */
export const DEMO_PASSWORD = 'SamplePass-2026';
/** Domain of sample accounts (.local is not routable). */
export const DEMO_EMAIL_DOMAIN = 'demo.podaywala.local';

export interface DemoArea {
  city: string;
  /** Area slug; omitted = whole city. */
  area?: string;
}

export interface DemoProduct {
  name: string;
  category: string;
  /** Subcategory slug within the category. */
  subcategory: string;
  unit: string;
  price: number;
  compareAtPrice?: number;
  minOrderQty?: number;
  stepQty?: number;
  maxOrderQty?: number;
  stockQuantity: number;
  leadTimeDays: number;
  deliveryChargeType?: 'SUPPLIER_AREA_FEE' | 'FREE';
  specs: Array<{ key: string; value: string }>;
  details: string;
  /** File name (without .jpg) under poday_wala_frontend/assets/photos/product(s)/. */
  photo?: string;
}

/**
 * Non-plant sample products (real plants come from the plant import, prisma/seed-plants.ts). The demo seed
 * puts them in the Poday Wala house store with isDemo = true.
 */
export const DEMO_PRODUCTS: readonly DemoProduct[] = [
  // 2 Pavers & hard landscaping
  { name: 'Interlocking paver (tuff tile) 60 mm, grey', category: 'pavers-hard-landscaping', subcategory: 'interlocking-pavers', unit: 'PER_SQ_FT', price: 85, minOrderQty: 100, stepQty: 10, stockQuantity: 30_000, leadTimeDays: 3, specs: [{ key: 'Thickness', value: '60 mm' }, { key: 'Colour', value: 'Grey' }, { key: 'Use', value: 'Pathways, patios' }], details: 'Machine-pressed concrete interlocking pavers.', photo: 'interlocking-paver' },
  { name: 'Driveway concrete paver 80 mm', category: 'pavers-hard-landscaping', subcategory: 'concrete-pavers', unit: 'PER_SQ_FT', price: 110, minOrderQty: 100, stepQty: 10, stockQuantity: 20_000, leadTimeDays: 3, specs: [{ key: 'Thickness', value: '80 mm' }, { key: 'Use', value: 'Driveways (car traffic)' }], details: 'Heavy-duty pavers for car porches and driveways.', photo: 'concrete-paver' },
  { name: 'Natural stone paving slab', category: 'pavers-hard-landscaping', subcategory: 'natural-stone-paving', unit: 'PER_SQ_FT', price: 280, minOrderQty: 50, stepQty: 5, stockQuantity: 5_000, leadTimeDays: 5, specs: [{ key: 'Finish', value: 'Natural cleft' }, { key: 'Thickness', value: '25-30 mm' }], details: 'Natural stone slabs for patios and garden paths.', photo: 'natural-stone-slab' },
  { name: 'Concrete kerb stone (2 ft)', category: 'pavers-hard-landscaping', subcategory: 'edging', unit: 'PER_PIECE', price: 350, minOrderQty: 10, stockQuantity: 2_000, leadTimeDays: 3, specs: [{ key: 'Length', value: '2 ft' }], details: 'Kerb stones for lawn and driveway edges.' },
  { name: 'Round stepping stone (18")', category: 'pavers-hard-landscaping', subcategory: 'stepping-stones', unit: 'PER_PIECE', price: 650, stockQuantity: 400, leadTimeDays: 3, specs: [{ key: 'Diameter', value: '18 inch' }], details: 'Textured concrete stepping stones for lawns.' },
  // 3 Outdoor tiling & flooring
  { name: 'Porcelain outdoor tile 60x60 (matt)', category: 'outdoor-tiling-flooring', subcategory: 'porcelain-tiles', unit: 'PER_SQ_FT', price: 260, minOrderQty: 40, stepQty: 4, stockQuantity: 10_000, leadTimeDays: 4, specs: [{ key: 'Size', value: '60 x 60 cm' }, { key: 'Finish', value: 'Matt, R11' }], details: 'Frost-resistant porcelain tiles for patios and terraces.', photo: 'porcelain-tile' },
  { name: 'Anti-slip tile 30x30', category: 'outdoor-tiling-flooring', subcategory: 'anti-slip-tiles', unit: 'PER_SQ_FT', price: 180, minOrderQty: 40, stepQty: 1, stockQuantity: 12_000, leadTimeDays: 3, specs: [{ key: 'Size', value: '30 x 30 cm' }, { key: 'Use', value: 'Poolsides, ramps, rooftops' }], details: 'Textured anti-slip tiles for wet outdoor areas.', photo: 'anti-slip-tile' },
  { name: 'Ceramic floor tile 40x40', category: 'outdoor-tiling-flooring', subcategory: 'ceramic-tiles', unit: 'PER_SQ_FT', price: 150, minOrderQty: 40, stepQty: 1, stockQuantity: 9_000, leadTimeDays: 3, specs: [{ key: 'Size', value: '40 x 40 cm' }], details: 'Durable ceramic tiles for verandas and covered patios.', photo: 'ceramic-tile' },
  // 4 Groundwork
  { name: 'Raised garden bed kit (galvanised steel, 6x3 ft)', category: 'groundwork-leveling', subcategory: 'raised-garden-beds', unit: 'PER_PIECE', price: 14_500, stockQuantity: 15, leadTimeDays: 4, specs: [{ key: 'Size', value: '6 x 3 x 1.5 ft' }, { key: 'Material', value: 'Galvanised steel' }], details: 'Bolt-together raised bed kit for vegetable and flower gardens.' },
  // 5 Irrigation & water features
  { name: 'Drip irrigation kit (50 plants)', category: 'irrigation-water-features', subcategory: 'drip-irrigation', unit: 'PER_PIECE', price: 6500, stockQuantity: 30, leadTimeDays: 2, specs: [{ key: 'Covers', value: 'Up to 50 plants' }, { key: 'Includes', value: 'Pipe, drippers, connectors' }], details: 'Do-it-yourself drip kit for beds and pots.', photo: 'drip-kit' },
  { name: 'Pop-up sprinkler head', category: 'irrigation-water-features', subcategory: 'sprinkler-systems', unit: 'PER_PIECE', price: 1100, stockQuantity: 200, leadTimeDays: 2, specs: [{ key: 'Radius', value: '2.5-4.5 m' }, { key: 'Inlet', value: '1/2 inch' }], details: 'Adjustable pop-up spray head for lawn irrigation.', photo: 'sprinkler-head' },
  { name: 'Garden hose pipe 1/2"', category: 'irrigation-water-features', subcategory: 'irrigation-pipes', unit: 'PER_RUNNING_FT', price: 45, minOrderQty: 25, stepQty: 5, stockQuantity: 5_000, leadTimeDays: 1, specs: [{ key: 'Diameter', value: '1/2 inch' }, { key: 'Material', value: 'Reinforced PVC' }], details: 'Flexible reinforced hose sold by the running foot.', photo: 'garden-hose' },
  { name: 'Three-tier garden fountain', category: 'irrigation-water-features', subcategory: 'water-fountains', unit: 'PER_PIECE', price: 38_000, stockQuantity: 5, leadTimeDays: 7, specs: [{ key: 'Height', value: '5 ft' }, { key: 'Pump', value: 'Included' }], details: 'Cast-concrete fountain with recirculating pump.', photo: 'fountain' },
  // 6 Outdoor structures & decoration
  { name: 'Garden bench (wrought iron and wood)', category: 'outdoor-structures-decor', subcategory: 'garden-seating', unit: 'PER_PIECE', price: 22_000, stockQuantity: 10, leadTimeDays: 5, specs: [{ key: 'Seats', value: '3' }, { key: 'Material', value: 'Wrought iron frame, treated wood' }], details: 'Classic three-seater bench for lawns and patios.', photo: 'garden-bench' },
  { name: 'Solar garden stake light', category: 'outdoor-structures-decor', subcategory: 'solar-lights', unit: 'PER_PIECE', price: 1400, stockQuantity: 300, leadTimeDays: 2, specs: [{ key: 'Battery', value: 'Rechargeable, solar' }, { key: 'Light', value: 'Warm white LED' }], details: 'Wire-free path and bed lighting.', photo: 'solar-light' },
  { name: 'LED garden lamp post (6 ft)', category: 'outdoor-structures-decor', subcategory: 'outdoor-lighting', unit: 'PER_PIECE', price: 9500, stockQuantity: 20, leadTimeDays: 4, specs: [{ key: 'Height', value: '6 ft' }, { key: 'Bulb', value: 'LED, 12 W' }], details: 'Weatherproof lamp post for driveways and lawns (installation by an electrician).', photo: 'garden-lamp' },
  { name: 'Decorative white pebbles (25 kg bag)', category: 'outdoor-structures-decor', subcategory: 'decorative-stones', unit: 'PER_BAG', price: 1100, stockQuantity: 250, leadTimeDays: 2, specs: [{ key: 'Size', value: '20-40 mm' }, { key: 'Weight', value: '25 kg' }], details: 'Polished pebbles for beds, borders and dry rivers.', photo: 'pebbles' },
  // 7 Gardening & landscape maintenance
  { name: 'Neem oil plant protection spray (1 litre)', category: 'garden-maintenance', subcategory: 'pest-and-disease-management', unit: 'PER_PIECE', price: 950, stockQuantity: 100, leadTimeDays: 1, specs: [{ key: 'Volume', value: '1 litre' }, { key: 'Type', value: 'Organic' }], details: 'Organic spray against common garden pests.' },
  // 8 Material carriage, transport & delivery
  { name: 'Ravi sand, per truckload (delivered)', category: 'material-transport-delivery', subcategory: 'sand-delivery', unit: 'PER_TRUCKLOAD', price: 18_000, stockQuantity: 50, leadTimeDays: 1, deliveryChargeType: 'FREE', specs: [{ key: 'Load', value: 'Approx. 300 cubic ft (mazda truck)' }, { key: 'Delivery', value: 'Included within Rawalpindi & Islamabad' }], details: 'Fine sand for paver bedding and plastering, delivered to site.' },
  { name: 'Crush gravel (bajri), per truckload', category: 'material-transport-delivery', subcategory: 'gravel-delivery', unit: 'PER_TRUCKLOAD', price: 22_000, stockQuantity: 50, leadTimeDays: 1, deliveryChargeType: 'FREE', specs: [{ key: 'Size', value: '1/2 - 3/4 inch' }, { key: 'Delivery', value: 'Included' }], details: 'Crushed stone for sub-base, drainage and concrete work.' },
  { name: 'Garden soil, per truckload', category: 'material-transport-delivery', subcategory: 'soil-delivery', unit: 'PER_TRUCKLOAD', price: 15_000, stockQuantity: 50, leadTimeDays: 1, deliveryChargeType: 'FREE', specs: [{ key: 'Type', value: 'Screened top soil' }, { key: 'Delivery', value: 'Included' }], details: 'Screened soil for filling and lawn preparation.' },
];

/**
 * Sample rate cards (source DEMO) - one per estimator calculator input. Keys are the stable lookup keys
 * the estimator uses (documented in README "Rate card keys"); `cityId` null = all active cities.
 */
export const DEMO_RATE_CARDS: ReadonlyArray<{ key: string; label: string; unit: string; rate: number; minCharge?: number; category?: string; service?: string; city?: string; notes: string }> = [
  { key: 'paver_installation', label: 'Paver installation (labour)', unit: 'PER_SQ_FT', rate: 45, minCharge: 15_000, category: 'pavers-hard-landscaping', service: 'paver-installation', notes: 'Sample rate for testing.' },
  { key: 'tile_installation', label: 'Outdoor tile installation (labour)', unit: 'PER_SQ_FT', rate: 55, minCharge: 15_000, category: 'outdoor-tiling-flooring', service: 'tile-installation', notes: 'Sample rate for testing.' },
  { key: 'ground_leveling', label: 'Ground leveling', unit: 'PER_SQ_FT', rate: 12, minCharge: 10_000, category: 'groundwork-leveling', service: 'ground-leveling', notes: 'Sample rate for testing.' },
  { key: 'grass_installation', label: 'Lawn grass installation (labour)', unit: 'PER_SQ_FT', rate: 18, minCharge: 8_000, category: 'plants-soft-landscaping', service: 'lawn-grass-installation', notes: 'Sample rate for testing.' },
  { key: 'soil_filling', label: 'Soil filling (labour)', unit: 'PER_CUBIC_FT', rate: 25, minCharge: 8_000, category: 'groundwork-leveling', service: 'soil-filling', notes: 'Sample rate for testing.' },
  { key: 'plant_installation', label: 'Planting (per plant)', unit: 'PER_PLANT', rate: 150, minCharge: 3_000, category: 'plants-soft-landscaping', service: 'plant-installation', notes: 'Sample rate for testing.' },
  { key: 'drip_irrigation_installation', label: 'Drip irrigation installation', unit: 'PER_RUNNING_FT', rate: 35, minCharge: 10_000, category: 'irrigation-water-features', service: 'drip-irrigation-installation', notes: 'Sample rate for testing.' },
  { key: 'sprinkler_installation', label: 'Sprinkler installation (per point)', unit: 'PER_PIECE', rate: 2_500, category: 'irrigation-water-features', service: 'sprinkler-system-installation', notes: 'Sample rate for testing. Priced per sprinkler point.' },
  { key: 'light_installation', label: 'Light fixture installation', unit: 'PER_PIECE', rate: 1_200, category: 'outdoor-structures-decor', service: 'outdoor-lighting-installation', notes: 'Sample rate for testing.' },
  { key: 'pergola_installation', label: 'Pergola construction', unit: 'PER_SQ_FT', rate: 1_800, minCharge: 60_000, category: 'outdoor-structures-decor', service: 'pergola-construction', notes: 'Sample rate for testing. Includes standard materials.' },
  { key: 'decorative_stone_installation', label: 'Decorative stone laying', unit: 'PER_SQ_FT', rate: 40, minCharge: 5_000, category: 'outdoor-structures-decor', service: 'decorative-stone-installation', notes: 'Sample rate for testing.' },
  { key: 'material_transport', label: 'Material transport (per truckload, within city)', unit: 'PER_TRUCKLOAD', rate: 6_500, category: 'material-transport-delivery', service: 'material-transport', notes: 'Sample rate for testing.' },
  { key: 'labour_day', label: 'Skilled labour (per day)', unit: 'PER_DAY', rate: 2_500, notes: 'Sample rate for testing.' },
  { key: 'labour_day', label: 'Skilled labour (per day), Islamabad', unit: 'PER_DAY', rate: 2_800, city: 'islamabad', notes: 'Sample city-specific rate for testing.' },
];

export const DEMO_CUSTOMERS = [
  { key: 'customer-ayesha', name: 'Sample Customer Ayesha', phone: '+923000000101', city: 'islamabad', area: 'f-10', line1: 'Sample house 12, Street 5' },
  { key: 'customer-bilal', name: 'Sample Customer Bilal', phone: '+923000000102', city: 'rawalpindi', area: 'bahria-town-phase-8', line1: 'Sample house 7, Street 3' },
] as const;

/** Sample product reviews only (single-vendor: no store or professional reviews). */
export const DEMO_REVIEWS: ReadonlyArray<{ author: string; rating: number; title: string; body: string; product: string }> = [
  { author: 'customer-ayesha', product: 'Interlocking paver (tuff tile) 60 mm, grey', rating: 4, title: 'As described', body: 'Sample review for testing. Consistent colour and size.' },
  { author: 'customer-bilal', product: 'Pop-up sprinkler head', rating: 5, title: 'Works well', body: 'Sample review for testing. Easy to fit and the spray radius adjusts nicely.' },
];

/** Sample staff accounts (ADMIN role + permissions), sample.<key>@demo.podaywala.local / DEMO_PASSWORD. */
export const DEMO_STAFF: ReadonlyArray<{ key: string; name: string; city: string; permissions: AdminPermission[]; teamMember?: { name: string; roleTitle: string; phone: string } }> = [
  { key: 'staff-ops', name: 'Sample - Staff Ops', city: 'islamabad', permissions: ['PROJECTS', 'ORDERS', 'SUPPORT', 'CATALOG'] },
  {
    key: 'crew-lead',
    name: 'Sample - Crew lead Imran',
    city: 'islamabad',
    permissions: ['FIELD_TEAM'],
    teamMember: { name: 'Sample - Crew lead Imran', roleTitle: 'Crew lead', phone: '+923000000201' },
  },
];

/** Sample crew members without a login (TeamMember rows, isDemo). */
export const DEMO_TEAM_MEMBERS: ReadonlyArray<{ name: string; roleTitle: string; city: string; categories: string[] }> = [
  { name: 'Sample - Gardener Asif', roleTitle: 'Gardener', city: 'islamabad', categories: ['plants-soft-landscaping', 'garden-maintenance'] },
  { name: 'Sample - Mason Javed', roleTitle: 'Mason', city: 'islamabad', categories: ['pavers-hard-landscaping', 'outdoor-tiling-flooring'] },
];

/**
 * Home feed banners for development / QA (added by CATALOG). They only advertise real app features with
 * in-app routes and frontend photo keys; production banners are created by admins.
 */
export const DEMO_HOME_BANNERS: ReadonlyArray<{ title: string; subtitle: string; imageKey: string; ctaLabel: string; ctaRoute: string; sortOrder: number }> = [
  {
    title: 'See your garden before you build it',
    subtitle: 'Upload a photo of your space and explore AI design concepts.',
    imageKey: 'hero.garden',
    ctaLabel: 'Try the AI designer',
    ctaRoute: '/design/new',
    sortOrder: 1,
  },
  {
    title: 'Book our landscaping team',
    subtitle: 'Describe your project once and our team prepares your quotation.',
    imageKey: 'hero.patio',
    ctaLabel: 'Request a quote',
    ctaRoute: '/request/new',
    sortOrder: 2,
  },
  {
    title: 'Landscaping materials, delivered',
    subtitle: 'Plants, pavers, tiles and more at Poday Wala prices.',
    imageKey: 'hero.farmhouse',
    ctaLabel: 'Shop materials',
    ctaRoute: '/products',
    sortOrder: 3,
  },
];

/** Sample products marked "Featured" (curated) so the Featured label can be QA'd (added by CATALOG). */
export const DEMO_FEATURED_PRODUCTS: readonly string[] = ['Pop-up sprinkler head', 'Interlocking paver (tuff tile) 60 mm, grey'];
