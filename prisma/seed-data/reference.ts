/**
 * Reference data for the production seed (ARCHITECTURE.md §2 rule 5, §4): locations, units, the 8
 * categories with every subcategory from the product brief, standard services, subscription plans and
 * AI packages. NO suppliers, products, prices of goods or labour rates here - those come from suppliers
 * and admins (sample data lives only in the opt-in demo seed).
 *
 * Area → city assignment for societies near the Islamabad / Rawalpindi border (Bahria Town, DHA) follows
 * common local usage; admins can move or rename areas later.
 */
import type { CatalogKind, CityStatus, UnitDimension } from '../../src/lib/db';

/** The plant catalogue tree applied on top of CATEGORIES (see ./plant-taxonomy.ts). */
export { PLANT_TAXONOMY, SECTION_ICONS, SUPERSEDED_PLANT_SECTIONS } from './plant-taxonomy';

/** "Pest and disease management" → "pest-and-disease-management". */
export function slugify(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// -----------------------------------------------------------------------------------------------------
// Locations
// -----------------------------------------------------------------------------------------------------

export const PROVINCES: ReadonlyArray<{ code: string; name: string; sortOrder: number }> = [
  { code: 'ICT', name: 'Islamabad Capital Territory', sortOrder: 1 },
  { code: 'PB', name: 'Punjab', sortOrder: 2 },
  { code: 'SD', name: 'Sindh', sortOrder: 3 },
  { code: 'KP', name: 'Khyber Pakhtunkhwa', sortOrder: 4 },
  { code: 'BA', name: 'Balochistan', sortOrder: 5 },
  { code: 'GB', name: 'Gilgit-Baltistan', sortOrder: 6 },
  { code: 'AJK', name: 'Azad Jammu and Kashmir', sortOrder: 7 },
];

export interface CitySeed {
  name: string;
  slug: string;
  provinceCode: string;
  status: CityStatus;
  isPilot: boolean;
  /** Approximate city-centre coordinates. */
  lat: number;
  lng: number;
  sortOrder: number;
  areas: readonly string[];
}

const ISLAMABAD_AREAS = [
  'E-7',
  'E-11',
  'F-6',
  'F-7',
  'F-8',
  'F-10',
  'F-11',
  'G-6',
  'G-7',
  'G-8',
  'G-9',
  'G-10',
  'G-11',
  'G-12',
  'G-13',
  'G-14',
  'G-15',
  'I-8',
  'D-12',
  'B-17',
  'DHA Phase 2',
  'Bahria Town Phase 1',
  'Bahria Town Phase 2',
  'Bahria Town Phase 3',
  'Bahria Town Phase 4',
  'Bahria Town Phase 5',
  'Bahria Town Phase 6',
  'Gulberg Greens',
  'Bani Gala',
  'Park Road',
  'Chak Shahzad Farmhouses',
  'PWD Housing Scheme',
  'Naval Anchorage',
  'Media Town',
] as const;

const RAWALPINDI_AREAS = [
  'Saddar',
  'Satellite Town',
  'Westridge',
  'Chaklala Scheme III',
  'Askari',
  'Bahria Town Phase 7',
  'Bahria Town Phase 8',
  'DHA Phase 1',
  'Gulraiz',
  'Adiala Road',
  'Peshawar Road',
  'Airport Housing Society',
  'Lalazar',
  'Defence Road',
] as const;

// Owner decision 2026-11-25: every main city of Pakistan is open (all provinces, AJK and Gilgit-Baltistan), with
// Poday Wala's flat shipping. The big cities list their well-known areas; the rest deliver city-wide.
const LAHORE_AREAS = [
  "DHA Phase 1",
  "DHA Phase 2",
  "DHA Phase 3",
  "DHA Phase 4",
  "DHA Phase 5",
  "DHA Phase 6",
  "Gulberg",
  "Model Town",
  "Johar Town",
  "Bahria Town",
  "Garden Town",
  "Lahore Cantt",
  "Wapda Town",
  "Valencia",
  "Lake City",
  "Faisal Town",
  "Iqbal Town",
  "Township",
  "Askari",
  "Cavalry Ground",
  "Shadman",
  "Samanabad",
  "State Life Society",
  "EME Society",
  "Paragon City",
  "Raiwind Road",
] as const;

const KARACHI_AREAS = [
  "DHA Phase 2",
  "DHA Phase 4",
  "DHA Phase 5",
  "DHA Phase 6",
  "DHA Phase 8",
  "Clifton",
  "Gulshan-e-Iqbal",
  "Gulistan-e-Jauhar",
  "North Nazimabad",
  "Nazimabad",
  "PECHS",
  "Bahria Town Karachi",
  "Malir Cantt",
  "Scheme 33",
  "Federal B Area",
  "Korangi",
  "Saddar",
  "Shah Faisal Colony",
  "Karsaz",
  "Naya Nazimabad",
  "Gulshan-e-Maymar",
  "Bath Island",
] as const;

const FAISALABAD_AREAS = [
  "Madina Town",
  "Peoples Colony",
  "Susan Road",
  "D Ground",
  "Gulberg",
  "Canal Road",
  "Jinnah Colony",
  "Eden Valley",
  "Wapda City",
  "Citi Housing",
  "Samanabad",
  "Satiana Road",
  "Faisalabad Cantt",
] as const;

const MULTAN_AREAS = [
  "Multan Cantt",
  "Gulgasht Colony",
  "Bosan Road",
  "DHA Multan",
  "Model Town",
  "Shah Rukn-e-Alam Colony",
  "Wapda Town",
  "Buch Villas",
  "Royal Orchard",
  "Mumtazabad",
  "New Multan",
  "Northern Bypass",
] as const;

const PESHAWAR_AREAS = [
  "Hayatabad",
  "University Town",
  "Peshawar Cantt",
  "Saddar",
  "DHA Peshawar",
  "Regi Model Town",
  "Gulbahar",
  "Warsak Road",
  "Ring Road",
  "Tehkal",
  "Dalazak Road",
  "Board Bazaar",
] as const;

const GUJRANWALA_AREAS = [
  "Satellite Town",
  "Model Town",
  "DC Colony",
  "Citi Housing",
  "Peoples Colony",
  "Wapda Town",
  "Garden Town",
  "GT Road",
  "Rahwali Cantt",
  "Master City",
] as const;

const SIALKOT_AREAS = [
  "Sialkot Cantt",
  "Model Town",
  "Paris Road",
  "Defence Road",
  "Citi Housing",
  "Kashmir Road",
  "Pasrur Road",
  "Daska Road",
] as const;

const HYDERABAD_AREAS = [
  "Latifabad",
  "Qasimabad",
  "Hyderabad Cantt",
  "Citizen Colony",
  "Saddar",
  "Defence",
  "Wadhu Wah Road",
  "Auto Bhan Road",
  "Hirabad",
] as const;

const QUETTA_AREAS = [
  "Quetta Cantt",
  "Jinnah Town",
  "Satellite Town",
  "Samungli Road",
  "Airport Road",
  "Zarghoon Road",
  "Shahbaz Town",
  "Chiltan Housing Scheme",
  "Model Town",
  "Sariab Road",
] as const;

export const CITIES: readonly CitySeed[] = [
  { name: 'Islamabad', slug: 'islamabad', provinceCode: 'ICT', status: 'ACTIVE', isPilot: true, lat: 33.6844, lng: 73.0479, sortOrder: 1, areas: ISLAMABAD_AREAS },
  { name: 'Rawalpindi', slug: 'rawalpindi', provinceCode: 'PB', status: 'ACTIVE', isPilot: true, lat: 33.5651, lng: 73.0169, sortOrder: 2, areas: RAWALPINDI_AREAS },
  { name: 'Lahore', slug: 'lahore', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 31.5204, lng: 74.3587, sortOrder: 3, areas: LAHORE_AREAS },
  { name: 'Karachi', slug: 'karachi', provinceCode: 'SD', status: 'ACTIVE', isPilot: false, lat: 24.8607, lng: 67.0011, sortOrder: 4, areas: KARACHI_AREAS },
  { name: 'Faisalabad', slug: 'faisalabad', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 31.4504, lng: 73.135, sortOrder: 5, areas: FAISALABAD_AREAS },
  { name: 'Multan', slug: 'multan', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 30.1575, lng: 71.5249, sortOrder: 6, areas: MULTAN_AREAS },
  { name: 'Peshawar', slug: 'peshawar', provinceCode: 'KP', status: 'ACTIVE', isPilot: false, lat: 34.0151, lng: 71.5249, sortOrder: 7, areas: PESHAWAR_AREAS },
  { name: 'Gujranwala', slug: 'gujranwala', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 32.1877, lng: 74.1945, sortOrder: 8, areas: GUJRANWALA_AREAS },
  { name: 'Sialkot', slug: 'sialkot', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 32.4945, lng: 74.5229, sortOrder: 9, areas: SIALKOT_AREAS },
  { name: 'Hyderabad', slug: 'hyderabad', provinceCode: 'SD', status: 'ACTIVE', isPilot: false, lat: 25.396, lng: 68.3578, sortOrder: 10, areas: HYDERABAD_AREAS },
  { name: 'Quetta', slug: 'quetta', provinceCode: 'BA', status: 'ACTIVE', isPilot: false, lat: 30.1798, lng: 66.975, sortOrder: 11, areas: QUETTA_AREAS },
  { name: "Abbottabad", slug: 'abbottabad', provinceCode: 'KP', status: 'ACTIVE', isPilot: false, lat: 34.1688, lng: 73.2215, sortOrder: 20, areas: [] },
  { name: "Attock", slug: 'attock', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 33.7667, lng: 72.36, sortOrder: 21, areas: [] },
  { name: "Badin", slug: 'badin', provinceCode: 'SD', status: 'ACTIVE', isPilot: false, lat: 24.656, lng: 68.837, sortOrder: 22, areas: [] },
  { name: "Bahawalnagar", slug: 'bahawalnagar', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 29.9987, lng: 73.2536, sortOrder: 23, areas: [] },
  { name: "Bahawalpur", slug: 'bahawalpur', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 29.3956, lng: 71.6836, sortOrder: 24, areas: [] },
  { name: "Bannu", slug: 'bannu', provinceCode: 'KP', status: 'ACTIVE', isPilot: false, lat: 32.9889, lng: 70.6056, sortOrder: 25, areas: [] },
  { name: "Bhakkar", slug: 'bhakkar', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 31.6253, lng: 71.0657, sortOrder: 26, areas: [] },
  { name: "Burewala", slug: 'burewala', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 30.1667, lng: 72.65, sortOrder: 27, areas: [] },
  { name: "Chakwal", slug: 'chakwal', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 32.9328, lng: 72.863, sortOrder: 28, areas: [] },
  { name: "Chaman", slug: 'chaman', provinceCode: 'BA', status: 'ACTIVE', isPilot: false, lat: 30.921, lng: 66.4597, sortOrder: 29, areas: [] },
  { name: "Charsadda", slug: 'charsadda', provinceCode: 'KP', status: 'ACTIVE', isPilot: false, lat: 34.1453, lng: 71.7308, sortOrder: 30, areas: [] },
  { name: "Chiniot", slug: 'chiniot', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 31.72, lng: 72.9789, sortOrder: 31, areas: [] },
  { name: "Chishtian", slug: 'chishtian', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 29.7967, lng: 72.8577, sortOrder: 32, areas: [] },
  { name: "Chitral", slug: 'chitral', provinceCode: 'KP', status: 'ACTIVE', isPilot: false, lat: 35.8518, lng: 71.7864, sortOrder: 33, areas: [] },
  { name: "Dadu", slug: 'dadu', provinceCode: 'SD', status: 'ACTIVE', isPilot: false, lat: 26.7319, lng: 67.775, sortOrder: 34, areas: [] },
  { name: "Daska", slug: 'daska', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 32.3243, lng: 74.35, sortOrder: 35, areas: [] },
  { name: "Dera Ghazi Khan", slug: 'dera-ghazi-khan', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 30.0561, lng: 70.6348, sortOrder: 36, areas: [] },
  { name: "Dera Ismail Khan", slug: 'dera-ismail-khan', provinceCode: 'KP', status: 'ACTIVE', isPilot: false, lat: 31.8313, lng: 70.9017, sortOrder: 37, areas: [] },
  { name: "Gilgit", slug: 'gilgit', provinceCode: 'GB', status: 'ACTIVE', isPilot: false, lat: 35.9208, lng: 74.308, sortOrder: 38, areas: [] },
  { name: "Gojra", slug: 'gojra', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 31.1487, lng: 72.6866, sortOrder: 39, areas: [] },
  { name: "Gujrat", slug: 'gujrat', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 32.5731, lng: 74.0789, sortOrder: 40, areas: [] },
  { name: "Gwadar", slug: 'gwadar', provinceCode: 'BA', status: 'ACTIVE', isPilot: false, lat: 25.1264, lng: 62.3225, sortOrder: 41, areas: [] },
  { name: "Hafizabad", slug: 'hafizabad', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 32.0709, lng: 73.688, sortOrder: 42, areas: [] },
  { name: "Haripur", slug: 'haripur', provinceCode: 'KP', status: 'ACTIVE', isPilot: false, lat: 33.9946, lng: 72.9336, sortOrder: 43, areas: [] },
  { name: "Hub", slug: 'hub', provinceCode: 'BA', status: 'ACTIVE', isPilot: false, lat: 25.05, lng: 66.8833, sortOrder: 44, areas: [] },
  { name: "Hunza", slug: 'hunza', provinceCode: 'GB', status: 'ACTIVE', isPilot: false, lat: 36.3167, lng: 74.65, sortOrder: 45, areas: [] },
  { name: "Jacobabad", slug: 'jacobabad', provinceCode: 'SD', status: 'ACTIVE', isPilot: false, lat: 28.2769, lng: 68.4514, sortOrder: 46, areas: [] },
  { name: "Jaranwala", slug: 'jaranwala', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 31.3333, lng: 73.4167, sortOrder: 47, areas: [] },
  { name: "Jhang", slug: 'jhang', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 31.2681, lng: 72.3181, sortOrder: 48, areas: [] },
  { name: "Jhelum", slug: 'jhelum', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 32.9425, lng: 73.7257, sortOrder: 49, areas: [] },
  { name: "Kamalia", slug: 'kamalia', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 30.7258, lng: 72.6447, sortOrder: 50, areas: [] },
  { name: "Kamoke", slug: 'kamoke', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 31.9744, lng: 74.2244, sortOrder: 51, areas: [] },
  { name: "Kasur", slug: 'kasur', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 31.1187, lng: 74.463, sortOrder: 52, areas: [] },
  { name: "Khairpur", slug: 'khairpur', provinceCode: 'SD', status: 'ACTIVE', isPilot: false, lat: 27.5295, lng: 68.7592, sortOrder: 53, areas: [] },
  { name: "Khanewal", slug: 'khanewal', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 30.3017, lng: 71.9321, sortOrder: 54, areas: [] },
  { name: "Khanpur", slug: 'khanpur', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 28.6475, lng: 70.6563, sortOrder: 55, areas: [] },
  { name: "Khushab", slug: 'khushab', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 32.2967, lng: 72.3525, sortOrder: 56, areas: [] },
  { name: "Khuzdar", slug: 'khuzdar', provinceCode: 'BA', status: 'ACTIVE', isPilot: false, lat: 27.8, lng: 66.6167, sortOrder: 57, areas: [] },
  { name: "Kohat", slug: 'kohat', provinceCode: 'KP', status: 'ACTIVE', isPilot: false, lat: 33.5869, lng: 71.4429, sortOrder: 58, areas: [] },
  { name: "Kot Addu", slug: 'kot-addu', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 30.4692, lng: 70.9644, sortOrder: 59, areas: [] },
  { name: "Kotli", slug: 'kotli', provinceCode: 'AJK', status: 'ACTIVE', isPilot: false, lat: 33.5156, lng: 73.9019, sortOrder: 60, areas: [] },
  { name: "Kotri", slug: 'kotri', provinceCode: 'SD', status: 'ACTIVE', isPilot: false, lat: 25.3656, lng: 68.3083, sortOrder: 61, areas: [] },
  { name: "Larkana", slug: 'larkana', provinceCode: 'SD', status: 'ACTIVE', isPilot: false, lat: 27.557, lng: 68.2264, sortOrder: 62, areas: [] },
  { name: "Layyah", slug: 'layyah', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 30.9693, lng: 70.9428, sortOrder: 63, areas: [] },
  { name: "Lodhran", slug: 'lodhran', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 29.5333, lng: 71.6333, sortOrder: 64, areas: [] },
  { name: "Loralai", slug: 'loralai', provinceCode: 'BA', status: 'ACTIVE', isPilot: false, lat: 30.3705, lng: 68.598, sortOrder: 65, areas: [] },
  { name: "Mandi Bahauddin", slug: 'mandi-bahauddin', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 32.5861, lng: 73.4917, sortOrder: 66, areas: [] },
  { name: "Mansehra", slug: 'mansehra', provinceCode: 'KP', status: 'ACTIVE', isPilot: false, lat: 34.3333, lng: 73.2, sortOrder: 67, areas: [] },
  { name: "Mardan", slug: 'mardan', provinceCode: 'KP', status: 'ACTIVE', isPilot: false, lat: 34.1989, lng: 72.0231, sortOrder: 68, areas: [] },
  { name: "Mianwali", slug: 'mianwali', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 32.5839, lng: 71.537, sortOrder: 69, areas: [] },
  { name: "Mingora (Swat)", slug: 'mingora', provinceCode: 'KP', status: 'ACTIVE', isPilot: false, lat: 34.7717, lng: 72.36, sortOrder: 70, areas: [] },
  { name: "Mirpur", slug: 'mirpur', provinceCode: 'AJK', status: 'ACTIVE', isPilot: false, lat: 33.1481, lng: 73.7517, sortOrder: 71, areas: [] },
  { name: "Mirpur Khas", slug: 'mirpur-khas', provinceCode: 'SD', status: 'ACTIVE', isPilot: false, lat: 25.5276, lng: 69.0111, sortOrder: 72, areas: [] },
  { name: "Muridke", slug: 'muridke', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 31.8022, lng: 74.2557, sortOrder: 73, areas: [] },
  { name: "Murree", slug: 'murree', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 33.907, lng: 73.3943, sortOrder: 74, areas: [] },
  { name: "Muzaffarabad", slug: 'muzaffarabad', provinceCode: 'AJK', status: 'ACTIVE', isPilot: false, lat: 34.37, lng: 73.4711, sortOrder: 75, areas: [] },
  { name: "Muzaffargarh", slug: 'muzaffargarh', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 30.0703, lng: 71.1933, sortOrder: 76, areas: [] },
  { name: "Narowal", slug: 'narowal', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 32.102, lng: 74.873, sortOrder: 77, areas: [] },
  { name: "Nawabshah", slug: 'nawabshah', provinceCode: 'SD', status: 'ACTIVE', isPilot: false, lat: 26.2442, lng: 68.41, sortOrder: 78, areas: [] },
  { name: "Nowshera", slug: 'nowshera', provinceCode: 'KP', status: 'ACTIVE', isPilot: false, lat: 34.0153, lng: 71.9747, sortOrder: 79, areas: [] },
  { name: "Okara", slug: 'okara', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 30.8138, lng: 73.4534, sortOrder: 80, areas: [] },
  { name: "Pakpattan", slug: 'pakpattan', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 30.3436, lng: 73.387, sortOrder: 81, areas: [] },
  { name: "Pattoki", slug: 'pattoki', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 31.0213, lng: 73.853, sortOrder: 82, areas: [] },
  { name: "Rahim Yar Khan", slug: 'rahim-yar-khan', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 28.4202, lng: 70.2952, sortOrder: 83, areas: [] },
  { name: "Rajanpur", slug: 'rajanpur', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 29.1044, lng: 70.3301, sortOrder: 84, areas: [] },
  { name: "Rawalakot", slug: 'rawalakot', provinceCode: 'AJK', status: 'ACTIVE', isPilot: false, lat: 33.8578, lng: 73.7604, sortOrder: 85, areas: [] },
  { name: "Sadiqabad", slug: 'sadiqabad', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 28.3006, lng: 70.1302, sortOrder: 86, areas: [] },
  { name: "Sahiwal", slug: 'sahiwal', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 30.6682, lng: 73.1114, sortOrder: 87, areas: [] },
  { name: "Sargodha", slug: 'sargodha', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 32.0836, lng: 72.6711, sortOrder: 88, areas: [] },
  { name: "Sheikhupura", slug: 'sheikhupura', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 31.7131, lng: 73.9783, sortOrder: 89, areas: [] },
  { name: "Shikarpur", slug: 'shikarpur', provinceCode: 'SD', status: 'ACTIVE', isPilot: false, lat: 27.9556, lng: 68.6382, sortOrder: 90, areas: [] },
  { name: "Sibi", slug: 'sibi', provinceCode: 'BA', status: 'ACTIVE', isPilot: false, lat: 29.543, lng: 67.8773, sortOrder: 91, areas: [] },
  { name: "Skardu", slug: 'skardu', provinceCode: 'GB', status: 'ACTIVE', isPilot: false, lat: 35.2971, lng: 75.6333, sortOrder: 92, areas: [] },
  { name: "Sukkur", slug: 'sukkur', provinceCode: 'SD', status: 'ACTIVE', isPilot: false, lat: 27.7052, lng: 68.8574, sortOrder: 93, areas: [] },
  { name: "Swabi", slug: 'swabi', provinceCode: 'KP', status: 'ACTIVE', isPilot: false, lat: 34.1201, lng: 72.4702, sortOrder: 94, areas: [] },
  { name: "Tando Adam", slug: 'tando-adam', provinceCode: 'SD', status: 'ACTIVE', isPilot: false, lat: 25.7676, lng: 68.6618, sortOrder: 95, areas: [] },
  { name: "Taxila", slug: 'taxila', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 33.7463, lng: 72.8397, sortOrder: 96, areas: [] },
  { name: "Thatta", slug: 'thatta', provinceCode: 'SD', status: 'ACTIVE', isPilot: false, lat: 24.7461, lng: 67.9236, sortOrder: 97, areas: [] },
  { name: "Toba Tek Singh", slug: 'toba-tek-singh', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 30.9709, lng: 72.4826, sortOrder: 98, areas: [] },
  { name: "Turbat", slug: 'turbat', provinceCode: 'BA', status: 'ACTIVE', isPilot: false, lat: 26.0023, lng: 63.044, sortOrder: 99, areas: [] },
  { name: "Umerkot", slug: 'umerkot', provinceCode: 'SD', status: 'ACTIVE', isPilot: false, lat: 25.3616, lng: 69.7362, sortOrder: 100, areas: [] },
  { name: "Vehari", slug: 'vehari', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 30.0445, lng: 72.3556, sortOrder: 101, areas: [] },
  { name: "Wah Cantt", slug: 'wah-cantt', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 33.7715, lng: 72.751, sortOrder: 102, areas: [] },
  { name: "Wazirabad", slug: 'wazirabad', provinceCode: 'PB', status: 'ACTIVE', isPilot: false, lat: 32.4425, lng: 74.12, sortOrder: 103, areas: [] },
  { name: "Zhob", slug: 'zhob', provinceCode: 'BA', status: 'ACTIVE', isPilot: false, lat: 31.3417, lng: 69.4486, sortOrder: 104, areas: [] },
];

// -----------------------------------------------------------------------------------------------------
// Units
// -----------------------------------------------------------------------------------------------------

export const UNITS: ReadonlyArray<{ code: string; label: string; shortLabel: string; dimension: UnitDimension; sortOrder: number }> = [
  { code: 'PER_PLANT', label: 'Per plant', shortLabel: 'plant', dimension: 'COUNT', sortOrder: 1 },
  { code: 'PER_PIECE', label: 'Per piece', shortLabel: 'pc', dimension: 'COUNT', sortOrder: 2 },
  { code: 'PER_SQ_FT', label: 'Per sq ft', shortLabel: 'sq ft', dimension: 'AREA', sortOrder: 3 },
  { code: 'PER_SQ_M', label: 'Per sq m', shortLabel: 'sq m', dimension: 'AREA', sortOrder: 4 },
  { code: 'PER_BAG', label: 'Per bag', shortLabel: 'bag', dimension: 'COUNT', sortOrder: 5 },
  { code: 'PER_KG', label: 'Per kg', shortLabel: 'kg', dimension: 'WEIGHT', sortOrder: 6 },
  { code: 'PER_CUBIC_FT', label: 'Per cubic ft', shortLabel: 'cu ft', dimension: 'VOLUME', sortOrder: 7 },
  { code: 'PER_TRUCKLOAD', label: 'Per truckload', shortLabel: 'truckload', dimension: 'LOAD', sortOrder: 8 },
  { code: 'PER_PROJECT', label: 'Per project', shortLabel: 'project', dimension: 'PROJECT', sortOrder: 9 },
  { code: 'PER_RUNNING_FT', label: 'Per running ft', shortLabel: 'rft', dimension: 'LENGTH', sortOrder: 10 },
  { code: 'PER_HOUR', label: 'Per hour', shortLabel: 'hr', dimension: 'TIME', sortOrder: 11 },
  { code: 'PER_VISIT', label: 'Per visit', shortLabel: 'visit', dimension: 'COUNT', sortOrder: 12 },
  { code: 'PER_MONTH', label: 'Per month', shortLabel: 'month', dimension: 'TIME', sortOrder: 13 },
  /** Added for labour day rates (rate card "labour_day"). */
  { code: 'PER_DAY', label: 'Per day', shortLabel: 'day', dimension: 'TIME', sortOrder: 14 },
];

// -----------------------------------------------------------------------------------------------------
// Categories & subcategories (every bullet of the product brief)
// -----------------------------------------------------------------------------------------------------

type Sub = readonly [name: string, kind: CatalogKind];

export interface CategorySeed {
  slug: string;
  name: string;
  shortName: string;
  description: string;
  /** lucide icon name */
  icon: string;
  imageKey: string;
  sortOrder: number;
  subcategories: readonly Sub[];
}

const P = 'PRODUCT' as const;
const S = 'SERVICE' as const;
const B = 'BOTH' as const;

export const CATEGORIES: readonly CategorySeed[] = [
  {
    slug: 'plants-soft-landscaping',
    name: 'Plants & Soft Landscaping',
    shortName: 'Plants',
    description: 'Indoor and outdoor plants, trees, hedges, lawns, vertical gardens, pots, soil and fertilizers - plus planting and plant care.',
    icon: 'sprout',
    imageKey: 'category.plants-soft-landscaping',
    sortOrder: 1,
    // Level-2 rows created as flat subcategories. The plant TREE (15 sections with their level-3 sub-sections,
    // docs/plant-taxonomy.json) is applied right after by applyPlantTaxonomy (./plant-taxonomy.ts): it re-orders
    // these so the plant sections come first, nests the sub-sections and hides the superseded legacy sections
    // (Outdoor / Decorative / Hanging plants, Shrubs, Herbs & vegetables) while nothing uses them.
    subcategories: [
      ['Indoor plants', P],
      ['Outdoor plants', P],
      ['Decorative plants', P],
      ['Flowering plants', P],
      ['Fruit plants', P],
      ['Herbs & vegetables', P],
      ['Palms', P],
      ['Seeds', P],
      ['Trees', P],
      ['Shrubs', P],
      ['Hedges', B],
      ['Flower beds', B],
      ['Lawn grass', B],
      ['Artificial grass', B],
      ['Vertical gardens', B],
      ['Green walls', B],
      ['Plant pots', P],
      ['Garden planters', P],
      ['Hanging plants', P],
      ['Soil', P],
      ['Compost', P],
      ['Mulch', P],
      ['Fertilizers', P],
      ['Plant installation', S],
      ['Tree planting', S],
      ['Plant maintenance', S],
      ['Pruning', S],
      ['Transplanting', S],
    ],
  },
  {
    slug: 'pavers-hard-landscaping',
    name: 'Pavers & Hard Landscaping',
    shortName: 'Pavers',
    description: 'Interlocking, concrete and natural stone pavers for driveways, pathways and patios - plus paving installation and repair.',
    icon: 'brick-wall',
    imageKey: 'category.pavers-hard-landscaping',
    sortOrder: 2,
    subcategories: [
      ['Interlocking pavers', P],
      ['Concrete pavers', P],
      ['Decorative pavers', P],
      ['Natural stone paving', P],
      ['Driveway paving', S],
      ['Garden pathways', S],
      ['Patio paving', S],
      ['Outdoor walkways', S],
      ['Stepping stones', P],
      ['Borders', P],
      ['Edging', P],
      ['Outdoor decking', B],
      ['Paver installation', S],
      ['Paver replacement', S],
      ['Paver repair', S],
    ],
  },
  {
    slug: 'outdoor-tiling-flooring',
    name: 'Outdoor Tiling & Flooring',
    shortName: 'Tiling',
    description: 'Anti-slip, porcelain, ceramic and natural stone tiles for patios, rooftops, poolsides and stairs - plus tiling and finishing work.',
    icon: 'layout-grid',
    imageKey: 'category.outdoor-tiling-flooring',
    sortOrder: 3,
    subcategories: [
      ['Outdoor floor tiles', P],
      ['Anti-slip tiles', P],
      ['Porcelain tiles', P],
      ['Ceramic tiles', P],
      ['Natural stone flooring', P],
      ['Patio tiles', P],
      ['Rooftop flooring', B],
      ['Poolside tiles', P],
      ['Outdoor stairs', B],
      ['Tile installation', S],
      ['Tile replacement', S],
      ['Tile repair', S],
      ['Grouting', S],
      ['Finishing', S],
    ],
  },
  {
    slug: 'groundwork-leveling',
    name: 'Groundwork, Leveling & Preparation',
    shortName: 'Groundwork',
    description: 'Land clearing, leveling, grading, excavation, soil filling, compaction and drainage preparation before landscaping.',
    icon: 'shovel',
    imageKey: 'category.groundwork-leveling',
    sortOrder: 4,
    subcategories: [
      ['Land clearing', S],
      ['Ground leveling', S],
      ['Ground grading', S],
      ['Excavation', S],
      ['Soil filling', S],
      ['Soil removal', S],
      ['Soil preparation', S],
      ['Ground compaction', S],
      ['Slope correction', S],
      ['Drainage preparation', S],
      ['Raised garden beds', B],
      ['Site measurements', S],
      ['Surface preparation', S],
    ],
  },
  {
    slug: 'irrigation-water-features',
    name: 'Irrigation & Water Features',
    shortName: 'Irrigation',
    description: 'Drip and sprinkler irrigation, pipes and fittings, garden drainage, fountains, ponds, waterfalls and rainwater collection.',
    icon: 'droplets',
    imageKey: 'category.irrigation-water-features',
    sortOrder: 5,
    subcategories: [
      ['Drip irrigation', B],
      ['Sprinkler systems', B],
      ['Garden watering systems', B],
      ['Irrigation pipes', P],
      ['Irrigation fittings', P],
      ['Garden drainage', S],
      ['Water fountains', B],
      ['Decorative ponds', B],
      ['Garden waterfalls', B],
      ['Water features', B],
      ['Rainwater collection', B],
    ],
  },
  {
    slug: 'outdoor-structures-decor',
    name: 'Outdoor Structures & Decoration',
    shortName: 'Structures',
    description: 'Pergolas, gazebos, seating, furniture, fences, retaining walls, outdoor kitchens and BBQ areas, lighting and garden decor.',
    icon: 'tent',
    imageKey: 'category.outdoor-structures-decor',
    sortOrder: 6,
    subcategories: [
      ['Pergolas', B],
      ['Gazebos', B],
      ['Garden seating', P],
      ['Outdoor furniture', P],
      ['Garden fences', B],
      ['Trellises', P],
      ['Retaining walls', S],
      ['Decorative stones', B],
      ['Garden sculptures', P],
      ['Outdoor kitchens', S],
      ['BBQ areas', S],
      ['Outdoor lighting', B],
      ['Solar lights', P],
      ['Garden decoration', B],
    ],
  },
  {
    slug: 'garden-maintenance',
    name: 'Gardening & Landscape Maintenance',
    shortName: 'Maintenance',
    description: 'Lawn mowing, hedge trimming, tree pruning, weeding, fertilizing, pest control, cleaning and regular garden care.',
    icon: 'scissors',
    imageKey: 'category.garden-maintenance',
    sortOrder: 7,
    subcategories: [
      ['Lawn mowing', S],
      ['Grass cutting', S],
      ['Hedge trimming', S],
      ['Tree pruning', S],
      ['Weed removal', S],
      ['Plant maintenance', S],
      ['Fertilizing', S],
      ['Pest and disease management', B],
      ['Garden cleaning', S],
      ['Seasonal gardening', S],
      ['Monthly maintenance', S],
      ['Farmhouse maintenance', S],
    ],
  },
  {
    slug: 'material-transport-delivery',
    name: 'Material Carriage, Transport & Delivery',
    shortName: 'Transport',
    description: 'Delivery of plants, pavers, tiles, soil, sand and gravel, loading and unloading, and removal of garden waste and debris.',
    icon: 'truck',
    imageKey: 'category.material-transport-delivery',
    sortOrder: 8,
    subcategories: [
      ['Plant delivery', S],
      ['Paver transportation', S],
      ['Tile transportation', S],
      ['Soil delivery', B],
      ['Sand delivery', B],
      ['Gravel delivery', B],
      ['Landscaping materials transportation', S],
      ['Loading and unloading', S],
      ['Material shifting', S],
      ['Garden waste removal', S],
      ['Old paving removal', S],
      ['Construction debris removal', S],
    ],
  },
];

// -----------------------------------------------------------------------------------------------------
// Standard services professionals can offer
// -----------------------------------------------------------------------------------------------------

export interface ServiceSeed {
  name: string;
  category: string;
  /** Subcategory name within the category (slugified for lookup). */
  subcategory: string | null;
  unit: string;
  description: string;
}

export const SERVICES: readonly ServiceSeed[] = [
  // 1 Plants & soft landscaping
  { name: 'Plant installation', category: 'plants-soft-landscaping', subcategory: 'Plant installation', unit: 'PER_PLANT', description: 'Planting supplied plants with bed preparation and first watering.' },
  { name: 'Tree planting', category: 'plants-soft-landscaping', subcategory: 'Tree planting', unit: 'PER_PLANT', description: 'Digging, planting and staking trees.' },
  { name: 'Lawn grass installation', category: 'plants-soft-landscaping', subcategory: 'Lawn grass', unit: 'PER_SQ_FT', description: 'Laying natural grass (sod or sprigs) on a prepared surface.' },
  { name: 'Artificial grass installation', category: 'plants-soft-landscaping', subcategory: 'Artificial grass', unit: 'PER_SQ_FT', description: 'Base preparation and fixing of artificial turf.' },
  { name: 'Vertical garden installation', category: 'plants-soft-landscaping', subcategory: 'Vertical gardens', unit: 'PER_SQ_FT', description: 'Wall-mounted planting systems and green walls.' },
  { name: 'Flower bed design & planting', category: 'plants-soft-landscaping', subcategory: 'Flower beds', unit: 'PER_PROJECT', description: 'Designing and planting seasonal or permanent flower beds.' },
  { name: 'Pruning', category: 'plants-soft-landscaping', subcategory: 'Pruning', unit: 'PER_VISIT', description: 'Shaping and pruning of plants and shrubs.' },
  { name: 'Transplanting', category: 'plants-soft-landscaping', subcategory: 'Transplanting', unit: 'PER_PLANT', description: 'Moving established plants and trees safely.' },
  // 2 Pavers & hard landscaping
  { name: 'Paver installation', category: 'pavers-hard-landscaping', subcategory: 'Paver installation', unit: 'PER_SQ_FT', description: 'Base preparation, sand bedding, laying and compacting pavers.' },
  { name: 'Driveway paving', category: 'pavers-hard-landscaping', subcategory: 'Driveway paving', unit: 'PER_SQ_FT', description: 'Heavy-duty paving for car driveways and porches.' },
  { name: 'Garden pathway construction', category: 'pavers-hard-landscaping', subcategory: 'Garden pathways', unit: 'PER_SQ_FT', description: 'Paved or stone pathways and walkways.' },
  { name: 'Patio paving', category: 'pavers-hard-landscaping', subcategory: 'Patio paving', unit: 'PER_SQ_FT', description: 'Paved patios and outdoor seating areas.' },
  { name: 'Edging & border installation', category: 'pavers-hard-landscaping', subcategory: 'Edging', unit: 'PER_RUNNING_FT', description: 'Kerb stones, borders and lawn edging.' },
  { name: 'Outdoor decking installation', category: 'pavers-hard-landscaping', subcategory: 'Outdoor decking', unit: 'PER_SQ_FT', description: 'Wood or composite decking.' },
  { name: 'Paver repair & replacement', category: 'pavers-hard-landscaping', subcategory: 'Paver repair', unit: 'PER_SQ_FT', description: 'Re-levelling, replacing and repairing paved areas.' },
  // 3 Outdoor tiling & flooring
  { name: 'Tile installation', category: 'outdoor-tiling-flooring', subcategory: 'Tile installation', unit: 'PER_SQ_FT', description: 'Outdoor floor tiling with adhesive or mortar bed.' },
  { name: 'Rooftop flooring', category: 'outdoor-tiling-flooring', subcategory: 'Rooftop flooring', unit: 'PER_SQ_FT', description: 'Rooftop terrace flooring and tiling.' },
  { name: 'Outdoor stairs tiling', category: 'outdoor-tiling-flooring', subcategory: 'Outdoor stairs', unit: 'PER_RUNNING_FT', description: 'Tiling and finishing of outdoor steps.' },
  { name: 'Tile repair & replacement', category: 'outdoor-tiling-flooring', subcategory: 'Tile repair', unit: 'PER_SQ_FT', description: 'Replacing broken or loose tiles.' },
  { name: 'Grouting & finishing', category: 'outdoor-tiling-flooring', subcategory: 'Grouting', unit: 'PER_SQ_FT', description: 'Grouting, sealing and final finishing of tiled areas.' },
  // 4 Groundwork
  { name: 'Land clearing', category: 'groundwork-leveling', subcategory: 'Land clearing', unit: 'PER_SQ_FT', description: 'Removing vegetation, rubble and debris from a site.' },
  { name: 'Ground leveling', category: 'groundwork-leveling', subcategory: 'Ground leveling', unit: 'PER_SQ_FT', description: 'Leveling and grading ground before landscaping.' },
  { name: 'Excavation', category: 'groundwork-leveling', subcategory: 'Excavation', unit: 'PER_CUBIC_FT', description: 'Digging for beds, foundations and drainage.' },
  { name: 'Soil filling', category: 'groundwork-leveling', subcategory: 'Soil filling', unit: 'PER_CUBIC_FT', description: 'Filling and spreading soil to raise or level ground.' },
  { name: 'Soil preparation', category: 'groundwork-leveling', subcategory: 'Soil preparation', unit: 'PER_SQ_FT', description: 'Tilling and amending soil for planting.' },
  { name: 'Ground compaction', category: 'groundwork-leveling', subcategory: 'Ground compaction', unit: 'PER_SQ_FT', description: 'Compacting sub-base for paving and structures.' },
  { name: 'Drainage preparation', category: 'groundwork-leveling', subcategory: 'Drainage preparation', unit: 'PER_RUNNING_FT', description: 'Trenching and slopes for surface water drainage.' },
  { name: 'Site measurement visit', category: 'groundwork-leveling', subcategory: 'Site measurements', unit: 'PER_VISIT', description: 'On-site measurements and assessment before a quotation.' },
  // 5 Irrigation & water features
  { name: 'Drip irrigation installation', category: 'irrigation-water-features', subcategory: 'Drip irrigation', unit: 'PER_RUNNING_FT', description: 'Drip lines, emitters and timers.' },
  { name: 'Sprinkler system installation', category: 'irrigation-water-features', subcategory: 'Sprinkler systems', unit: 'PER_PIECE', description: 'Sprinkler points, piping and controllers (priced per sprinkler point).' },
  { name: 'Garden drainage installation', category: 'irrigation-water-features', subcategory: 'Garden drainage', unit: 'PER_RUNNING_FT', description: 'French drains, channels and soakaways.' },
  { name: 'Fountain installation', category: 'irrigation-water-features', subcategory: 'Water fountains', unit: 'PER_PIECE', description: 'Installing fountains with pump and plumbing.' },
  { name: 'Pond & water feature construction', category: 'irrigation-water-features', subcategory: 'Decorative ponds', unit: 'PER_PROJECT', description: 'Decorative ponds, waterfalls and water features.' },
  { name: 'Rainwater harvesting setup', category: 'irrigation-water-features', subcategory: 'Rainwater collection', unit: 'PER_PROJECT', description: 'Rainwater collection tanks, filters and piping.' },
  // 6 Outdoor structures & decoration
  { name: 'Pergola construction', category: 'outdoor-structures-decor', subcategory: 'Pergolas', unit: 'PER_SQ_FT', description: 'Wood, steel or aluminium pergolas.' },
  { name: 'Gazebo construction', category: 'outdoor-structures-decor', subcategory: 'Gazebos', unit: 'PER_PROJECT', description: 'Gazebos and garden pavilions.' },
  { name: 'Garden fence installation', category: 'outdoor-structures-decor', subcategory: 'Garden fences', unit: 'PER_RUNNING_FT', description: 'Fencing, trellis panels and screens.' },
  { name: 'Retaining wall construction', category: 'outdoor-structures-decor', subcategory: 'Retaining walls', unit: 'PER_RUNNING_FT', description: 'Stone, block and concrete retaining walls.' },
  { name: 'Outdoor lighting installation', category: 'outdoor-structures-decor', subcategory: 'Outdoor lighting', unit: 'PER_PIECE', description: 'Garden, path and facade light fittings and wiring.' },
  { name: 'Decorative stone installation', category: 'outdoor-structures-decor', subcategory: 'Decorative stones', unit: 'PER_SQ_FT', description: 'Pebble, gravel and decorative stone beds.' },
  { name: 'Outdoor kitchen & BBQ area', category: 'outdoor-structures-decor', subcategory: 'Outdoor kitchens', unit: 'PER_PROJECT', description: 'Built-in BBQ counters and outdoor kitchens.' },
  // 7 Gardening & landscape maintenance
  { name: 'Lawn mowing', category: 'garden-maintenance', subcategory: 'Lawn mowing', unit: 'PER_VISIT', description: 'Mowing and edging lawns.' },
  { name: 'Hedge trimming', category: 'garden-maintenance', subcategory: 'Hedge trimming', unit: 'PER_VISIT', description: 'Shaping and trimming hedges.' },
  { name: 'Tree pruning', category: 'garden-maintenance', subcategory: 'Tree pruning', unit: 'PER_PLANT', description: 'Pruning and thinning of trees (priced per tree).' },
  { name: 'Weed removal', category: 'garden-maintenance', subcategory: 'Weed removal', unit: 'PER_VISIT', description: 'Manual and targeted weed control.' },
  { name: 'Pest & disease treatment', category: 'garden-maintenance', subcategory: 'Pest and disease management', unit: 'PER_VISIT', description: 'Diagnosis and treatment of plant pests and diseases.' },
  { name: 'Garden cleaning', category: 'garden-maintenance', subcategory: 'Garden cleaning', unit: 'PER_VISIT', description: 'Clearing leaves, debris and garden waste.' },
  { name: 'Seasonal planting', category: 'garden-maintenance', subcategory: 'Seasonal gardening', unit: 'PER_PROJECT', description: 'Seasonal flower and vegetable planting.' },
  { name: 'Monthly garden maintenance', category: 'garden-maintenance', subcategory: 'Monthly maintenance', unit: 'PER_MONTH', description: 'Regular monthly garden care visits.' },
  { name: 'Farmhouse maintenance', category: 'garden-maintenance', subcategory: 'Farmhouse maintenance', unit: 'PER_MONTH', description: 'Ongoing landscape care for farmhouses.' },
  // 8 Material carriage, transport & delivery
  { name: 'Material transport', category: 'material-transport-delivery', subcategory: 'Landscaping materials transportation', unit: 'PER_TRUCKLOAD', description: 'Carriage of pavers, tiles, plants and materials within the city.' },
  { name: 'Loading & unloading', category: 'material-transport-delivery', subcategory: 'Loading and unloading', unit: 'PER_TRUCKLOAD', description: 'Labour for loading, unloading and shifting materials.' },
  { name: 'Garden waste removal', category: 'material-transport-delivery', subcategory: 'Garden waste removal', unit: 'PER_TRUCKLOAD', description: 'Removing green waste and cuttings.' },
  { name: 'Old paving removal', category: 'material-transport-delivery', subcategory: 'Old paving removal', unit: 'PER_SQ_FT', description: 'Breaking up and removing old paving.' },
  { name: 'Construction debris removal', category: 'material-transport-delivery', subcategory: 'Construction debris removal', unit: 'PER_TRUCKLOAD', description: 'Removing rubble and construction debris.' },
];

// -----------------------------------------------------------------------------------------------------
// AI packages (single-vendor: seller subscription plans and commission rules are no longer seeded)
// -----------------------------------------------------------------------------------------------------

const AI_PRICE_NOTE = 'Editable introductory test price.';

export const AI_PACKAGES: ReadonlyArray<{
  code: string;
  name: string;
  description: string;
  price: number;
  generationCredits: number;
  editCredits: number;
  includesMaterialReport: boolean;
  perUserLimit: number | null;
  sortOrder: number;
}> = [
  { code: 'INTRO', name: 'Free intro design', description: 'Try the AI Garden Designer once for free: 1 design concept and 1 edit.', price: 0, generationCredits: 1, editCredits: 1, includesMaterialReport: false, perUserLimit: 1, sortOrder: 1 },
  { code: 'BASIC', name: 'Basic', description: `1 design concept and 2 edits. ${AI_PRICE_NOTE}`, price: 499, generationCredits: 1, editCredits: 2, includesMaterialReport: false, perUserLimit: null, sortOrder: 2 },
  { code: 'MULTI', name: 'Multi-concept', description: `4 design concepts and 4 edits. ${AI_PRICE_NOTE}`, price: 999, generationCredits: 4, editCredits: 4, includesMaterialReport: false, perUserLimit: null, sortOrder: 3 },
  { code: 'PREMIUM', name: 'Premium', description: `6 design concepts, 10 edits and a material & cost report. ${AI_PRICE_NOTE}`, price: 1999, generationCredits: 6, editCredits: 10, includesMaterialReport: true, perUserLimit: null, sortOrder: 4 },
];

