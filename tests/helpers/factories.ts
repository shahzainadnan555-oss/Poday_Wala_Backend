/**
 * Test data factories. They need the reference data (call `resetDb()` first) and create realistic,
 * valid rows with unique emails / phones / slugs.
 *
 *   const customer = await createUser({ phoneVerified: true });
 *   const admin = await createUser({ roles: ['ADMIN'], adminPermissions: ['FINANCE'] });
 *   const { user: proUser, profile } = await createProfessional({ categorySlugs: ['pavers-hard-landscaping'] });
 *   const { user: supplierUser, supplier } = await createSupplier();
 *   const product = await createProduct({ supplierId: supplier.id, price: 1200 });
 *   const { user, address } = await createCustomerWithAddress();
 *   const house = await createHouse();   // single-vendor house user / store / team (src/lib/house.ts)
 */
import { randomInt } from 'node:crypto';

import { hashPassword } from '../../src/lib/auth/passwords';
import { ensureHouse, invalidateHouseCache, type House } from '../../src/lib/house';
import {
  prisma,
  type AdminPermission,
  type Address,
  type Product,
  type ProductStatus,
  type ProfessionalProfile,
  type Role,
  type SupplierProfile,
  type User,
  type UserStatus,
  type VerificationStatus,
} from '../../src/lib/db';

let sequence = 0;
/** Short unique suffix for emails, slugs and names. */
export function uniqueSuffix(): string {
  sequence += 1;
  return `${Date.now().toString(36)}${sequence.toString(36)}${randomInt(36 ** 3).toString(36)}`;
}

/** A random valid Pakistani mobile number in E.164 (0300 / 0333 / 0345 / 0312 ranges). */
export function randomPkMobile(): string {
  const prefixes = ['300', '333', '345', '312'];
  const prefix = prefixes[randomInt(prefixes.length)] ?? '300';
  return `+92${prefix}${String(randomInt(1_000_000, 9_999_999))}`;
}

/** Looks up a seeded city by slug (default "islamabad"). */
export async function getCity(slug = 'islamabad') {
  return prisma.city.findUniqueOrThrow({ where: { slug } });
}

/** Looks up a seeded area of a city by slug. */
export async function getArea(citySlug: string, areaSlug: string) {
  const city = await getCity(citySlug);
  return prisma.area.findUniqueOrThrow({ where: { cityId_slug: { cityId: city.id, slug: areaSlug } } });
}

/** Looks up a seeded category by slug. */
export async function getCategory(slug = 'plants-soft-landscaping') {
  return prisma.category.findUniqueOrThrow({ where: { slug } });
}

/** Looks up a seeded subcategory by category slug and subcategory slug. */
export async function getSubcategory(categorySlug: string, subcategorySlug: string) {
  const category = await getCategory(categorySlug);
  return prisma.subcategory.findUniqueOrThrow({ where: { categoryId_slug: { categoryId: category.id, slug: subcategorySlug } } });
}

/** Looks up a seeded unit by code (default PER_PIECE). */
export async function getUnit(code = 'PER_PIECE') {
  return prisma.unit.findUniqueOrThrow({ where: { code } });
}

/** Options for {@link createUser}. */
export interface CreateUserOptions {
  name?: string | null;
  /** Default: a unique @test.podaywala.local address. Pass null for a phone-only account. */
  email?: string | null;
  /** E.164; generated when phoneVerified is true and no phone is given. */
  phone?: string | null;
  /** Plain password (hashed with argon2id). Default: none. */
  password?: string;
  roles?: Role[];
  activeRole?: Role;
  adminPermissions?: AdminPermission[];
  phoneVerified?: boolean;
  /** Default true when the user has an email. */
  emailVerified?: boolean;
  status?: UserStatus;
  /** City slug (default "islamabad"); null for none. */
  citySlug?: string | null;
}

/** Creates a user (+ EMAIL / PHONE identities). */
export async function createUser(options: CreateUserOptions = {}): Promise<User> {
  const suffix = uniqueSuffix();
  const roles = options.roles ?? ['CUSTOMER'];
  const email = options.email === undefined ? `user-${suffix}@test.podaywala.local` : options.email;
  const phone = options.phone ?? (options.phoneVerified ? randomPkMobile() : null);
  const now = new Date();
  const emailVerified = options.emailVerified ?? Boolean(email);
  const city = options.citySlug === null ? null : await getCity(options.citySlug ?? 'islamabad');

  return prisma.user.create({
    data: {
      name: options.name === undefined ? `Test User ${suffix}` : options.name,
      email,
      emailVerifiedAt: email && emailVerified ? now : null,
      phone,
      phoneVerifiedAt: phone && options.phoneVerified ? now : null,
      passwordHash: options.password ? await hashPassword(options.password) : null,
      roles,
      activeRole: options.activeRole ?? roles[0] ?? 'CUSTOMER',
      adminPermissions: options.adminPermissions ?? [],
      status: options.status ?? 'ACTIVE',
      cityId: city?.id ?? null,
      identities: {
        create: [
          ...(email ? [{ provider: 'EMAIL' as const, providerUserId: email, email, verifiedAt: emailVerified ? now : null }] : []),
          ...(phone && options.phoneVerified ? [{ provider: 'PHONE' as const, providerUserId: phone, verifiedAt: now }] : []),
        ],
      },
    },
  });
}

/** Options for {@link createProfessional}. */
export interface CreateProfessionalOptions {
  user?: CreateUserOptions;
  displayName?: string;
  citySlug?: string;
  /** Category slugs (default plants + maintenance). */
  categorySlugs?: string[];
  verificationStatus?: VerificationStatus;
  acceptingWork?: boolean;
  /** Service areas; default: the whole profile city. */
  serviceAreas?: Array<{ citySlug: string; areaSlug?: string }>;
}

/** Creates a PROFESSIONAL user with an (APPROVED by default) profile, categories and service areas. */
export async function createProfessional(options: CreateProfessionalOptions = {}): Promise<{ user: User; profile: ProfessionalProfile }> {
  const citySlug = options.citySlug ?? 'islamabad';
  const user = await createUser({ roles: ['PROFESSIONAL', 'CUSTOMER'], activeRole: 'PROFESSIONAL', phoneVerified: true, citySlug, ...options.user });
  const city = await getCity(citySlug);
  const categories = await prisma.category.findMany({
    where: { slug: { in: options.categorySlugs ?? ['plants-soft-landscaping', 'garden-maintenance'] } },
    select: { id: true },
  });
  const areas = await Promise.all(
    (options.serviceAreas ?? [{ citySlug }]).map(async (area) => ({
      cityId: (await getCity(area.citySlug)).id,
      areaId: area.areaSlug ? (await getArea(area.citySlug, area.areaSlug)).id : null,
    })),
  );
  const verificationStatus = options.verificationStatus ?? 'APPROVED';
  const profile = await prisma.professionalProfile.create({
    data: {
      userId: user.id,
      displayName: options.displayName ?? `Test Pro ${uniqueSuffix()}`,
      cityId: city.id,
      experienceYears: 5,
      verificationStatus,
      verifiedAt: verificationStatus === 'APPROVED' ? new Date() : null,
      acceptingWork: options.acceptingWork ?? true,
      categories: { create: categories.map((category) => ({ categoryId: category.id })) },
      serviceAreas: { create: areas },
    },
  });
  return { user, profile };
}

/** Options for {@link createSupplier}. */
export interface CreateSupplierOptions {
  user?: CreateUserOptions;
  businessName?: string;
  citySlug?: string;
  verificationStatus?: VerificationStatus;
  /** Delivery areas; default: the whole supplier city with fee 500 and ETA 2 days. */
  deliveryAreas?: Array<{ citySlug: string; areaSlug?: string; deliveryFee?: number; etaDays?: number; minOrderAmount?: number }>;
}

/** Creates a SUPPLIER user with an (APPROVED by default) supplier profile and delivery areas. */
export async function createSupplier(options: CreateSupplierOptions = {}): Promise<{ user: User; supplier: SupplierProfile }> {
  const citySlug = options.citySlug ?? 'islamabad';
  const suffix = uniqueSuffix();
  const user = await createUser({ roles: ['SUPPLIER', 'CUSTOMER'], activeRole: 'SUPPLIER', phoneVerified: true, citySlug, ...options.user });
  const city = await getCity(citySlug);
  const deliveryAreas = await Promise.all(
    (options.deliveryAreas ?? [{ citySlug }]).map(async (area) => ({
      cityId: (await getCity(area.citySlug)).id,
      areaId: area.areaSlug ? (await getArea(area.citySlug, area.areaSlug)).id : null,
      deliveryFee: area.deliveryFee ?? 500,
      etaDays: area.etaDays ?? 2,
      minOrderAmount: area.minOrderAmount ?? null,
    })),
  );
  const verificationStatus = options.verificationStatus ?? 'APPROVED';
  const businessName = options.businessName ?? `Test Supplier ${suffix}`;
  const supplier = await prisma.supplierProfile.create({
    data: {
      userId: user.id,
      businessName,
      slug: `test-supplier-${suffix}`,
      cityId: city.id,
      verificationStatus,
      verifiedAt: verificationStatus === 'APPROVED' ? new Date() : null,
      deliveryAreas: { create: deliveryAreas },
    },
  });
  return { user, supplier };
}

/** Options for {@link createHouse}. */
export interface CreateHouseOptions {
  /** House store delivery areas, created only when the store has none. Default: the whole of Islamabad, fee 500, ETA 2 days. */
  deliveryAreas?: Array<{ citySlug: string; areaSlug?: string; deliveryFee?: number; etaDays?: number; minOrderAmount?: number }>;
}

/**
 * SINGLE-VENDOR: creates (idempotently) the house user, house store ("poday-wala-official") and house team
 * profile via src/lib/house.ts ensureHouse(), plus delivery areas for the store when it has none.
 *
 *   const house = await createHouse();
 *   const product = await createProduct({ supplierId: house.storeId });
 */
export async function createHouse(
  options: CreateHouseOptions = {},
): Promise<House & { user: User; store: SupplierProfile; team: ProfessionalProfile }> {
  invalidateHouseCache();
  const house = await ensureHouse(prisma);
  const existingAreas = await prisma.supplierDeliveryArea.count({ where: { supplierId: house.storeId } });
  if (existingAreas === 0) {
    const areas = options.deliveryAreas ?? [{ citySlug: 'islamabad' }];
    for (const area of areas) {
      await prisma.supplierDeliveryArea.create({
        data: {
          supplierId: house.storeId,
          cityId: (await getCity(area.citySlug)).id,
          areaId: area.areaSlug ? (await getArea(area.citySlug, area.areaSlug)).id : null,
          deliveryFee: area.deliveryFee ?? 500,
          etaDays: area.etaDays ?? 2,
          minOrderAmount: area.minOrderAmount ?? null,
        },
      });
    }
  }
  const [user, store, team] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: house.userId } }),
    prisma.supplierProfile.findUniqueOrThrow({ where: { id: house.storeId } }),
    prisma.professionalProfile.findUniqueOrThrow({ where: { id: house.teamProfileId } }),
  ]);
  return { ...house, user, store, team };
}

/** Options for {@link createProduct}. */
export interface CreateProductOptions {
  /** Default: a new APPROVED supplier. */
  supplierId?: string;
  name?: string;
  categorySlug?: string;
  subcategorySlug?: string | null;
  unitCode?: string;
  price?: number;
  compareAtPrice?: number | null;
  status?: ProductStatus;
  stockQuantity?: number;
  trackInventory?: boolean;
  minOrderQty?: number;
  stepQty?: number;
  maxOrderQty?: number | null;
}

/** Creates a product (ACTIVE, in stock by default). */
export async function createProduct(options: CreateProductOptions = {}): Promise<Product> {
  const supplierId = options.supplierId ?? (await createSupplier()).supplier.id;
  const categorySlug = options.categorySlug ?? 'plants-soft-landscaping';
  const category = await getCategory(categorySlug);
  const subcategorySlug = options.subcategorySlug === undefined ? (categorySlug === 'plants-soft-landscaping' ? 'indoor-plants' : null) : options.subcategorySlug;
  const subcategory = subcategorySlug ? await getSubcategory(categorySlug, subcategorySlug) : null;
  const unit = await getUnit(options.unitCode ?? 'PER_PIECE');
  const suffix = uniqueSuffix();
  return prisma.product.create({
    data: {
      supplierId,
      categoryId: category.id,
      subcategoryId: subcategory?.id ?? null,
      name: options.name ?? `Test product ${suffix}`,
      slug: `test-product-${suffix}`,
      description: 'Test product.',
      unitId: unit.id,
      price: options.price ?? 1000,
      compareAtPrice: options.compareAtPrice ?? null,
      status: options.status ?? 'ACTIVE',
      stockQuantity: options.stockQuantity ?? 100,
      trackInventory: options.trackInventory ?? true,
      minOrderQty: options.minOrderQty ?? 1,
      stepQty: options.stepQty ?? 1,
      maxOrderQty: options.maxOrderQty ?? null,
    },
  });
}

/** Creates a CUSTOMER with a verified phone and a default address (Islamabad, F-7 by default). */
export async function createCustomerWithAddress(
  options: { user?: CreateUserOptions; citySlug?: string; areaSlug?: string } = {},
): Promise<{ user: User; address: Address }> {
  const citySlug = options.citySlug ?? 'islamabad';
  const user = await createUser({ phoneVerified: true, citySlug, ...options.user });
  const city = await getCity(citySlug);
  const area = await getArea(citySlug, options.areaSlug ?? (citySlug === 'islamabad' ? 'f-7' : 'saddar'));
  const address = await prisma.address.create({
    data: {
      userId: user.id,
      label: 'Home',
      contactName: user.name ?? 'Test Customer',
      contactPhone: user.phone ?? randomPkMobile(),
      line1: 'House 1, Street 1',
      areaId: area.id,
      cityId: city.id,
      isDefault: true,
    },
  });
  return { user, address };
}
