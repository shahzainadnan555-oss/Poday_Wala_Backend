/**
 * Estimator DTOs - OWNER: ENGAGEMENT. Results are always labelled INDICATIVE_ESTIMATE (ARCHITECTURE.md
 * §2 rule 6) and carry the disclaimer.
 */
import type { CityStatus, ProjectStatus } from '../../lib/db';
import type { ProductCardDTO } from '../catalog/dto';
import type { CalculatorKey, InputFieldDTO, ProductSlotDTO, RateCardUseDTO } from './calculators';
import type { EngineResult } from './engine';

/** The normalised request an estimate was computed from (re-usable to reopen the calculator). */
export interface EstimateRequestDTO {
  calculator: CalculatorKey;
  cityId: string;
  areaId: string | null;
  productId: string | null;
  inputs: Record<string, unknown>;
}

/** POST /estimator/:calculator/estimate response. */
export interface EstimateResultDTO extends EngineResult {
  label: 'INDICATIVE_ESTIMATE';
  calculator: CalculatorKey;
  calculatorLabel: string;
  currency: 'PKR';
  city: { id: string; name: string; slug: string; status: CityStatus };
  area: { id: string; name: string } | null;
  /** e.g. "30 ft × 15 ft (450 sq ft) of paving". */
  summary: string;
  /** Suggested project title when a quotation is requested. */
  projectTitle: string;
  areaSqFt: number | null;
  request: EstimateRequestDTO;
  disclaimer: string;
  generatedAt: string;
}

/** One calculator of GET /estimator/calculators. */
export interface CalculatorDTO {
  key: CalculatorKey;
  label: string;
  description: string;
  /** lucide icon name. */
  icon: string;
  /** Frontend photo key (src/constants/photos.ts), e.g. "category.pavers-hard-landscaping". */
  imageKey: string;
  categorySlug: string;
  inputs: InputFieldDTO[];
  productSlots: ProductSlotDTO[];
  /** `available` is set when a cityId was given: whether the city has that rate card. */
  rateCards: Array<RateCardUseDTO & { available: boolean | null }>;
  notes: string[];
}

/** GET /estimator/calculators response. */
export interface CalculatorsDTO {
  items: CalculatorDTO[];
  wastagePercent: number;
  currency: 'PKR';
  disclaimer: string;
  city: { id: string; name: string; status: CityStatus } | null;
}

/** A product of the estimator product picker. */
export interface EstimatorProductDTO extends ProductCardDTO {
  estimator: {
    slot: string;
    /** How the quantity will be worked out, e.g. 'About 4.65 pieces per sq ft (from "Size: 200 x 100 mm")'; null = sold in the measured unit. */
    quantityNote: string | null;
    /** Delivery of this product to the chosen city/area. */
    delivery: { available: boolean; message: string };
  };
}

/** A saved estimate in lists. */
export interface SavedEstimateSummaryDTO {
  id: string;
  name: string;
  calculator: string;
  calculatorLabel: string;
  summary: string;
  city: { id: string; name: string } | null;
  total: number;
  status: string;
  containsSampleData: boolean;
  lineCount: number;
  missingCount: number;
  projectId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A saved estimate with its full result. */
export interface SavedEstimateDTO extends SavedEstimateSummaryDTO {
  request: EstimateRequestDTO;
  result: EstimateResultDTO;
  project: { id: string; ref: string; status: ProjectStatus; route: string } | null;
}

/** POST /estimator/saved/:id/request-quote response. */
export interface RequestQuoteDTO {
  projectId: string;
  projectRef: string;
  status: ProjectStatus;
  /** Where the app goes next: the request wizard for a DRAFT, else the project screen. */
  route: string;
  /** False when the estimate already had an open project (no duplicate is created). */
  created: boolean;
}
