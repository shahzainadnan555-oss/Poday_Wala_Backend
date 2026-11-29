import { describe, expect, it } from 'vitest';

import { DECORATIVE_STONE_KG_PER_CU_FT } from '../../src/modules/estimator/calculators';
import { productQuantity, quantifyProduct } from '../../src/modules/estimator/engine';
import {
  parseFootprintSqFt,
  parseLengthFt,
  parseVolumeCuFt,
  parseWeightKg,
  pieceLengthFt,
  piecesPerSqFt,
  readSpecs,
  unitVolumeCuFt,
  unitWeightKg,
} from '../../src/modules/estimator/specs';
import { areaSqFt, CU_FT_PER_CU_M, describeArea, measureInUnit, roundTo, SQ_FT_PER_SQ_M } from '../../src/modules/estimator/units';

const unit = (code: string, shortLabel = 'unit') => ({ code, label: `Per ${shortLabel}`, shortLabel, dimension: 'COUNT' as const });

describe('estimator unit conversions', () => {
  it('converts areas (sq ft ↔ sq m) and length × width in feet or metres', () => {
    expect(roundTo(SQ_FT_PER_SQ_M, 4)).toBe(10.7639);
    expect(roundTo(CU_FT_PER_CU_M, 4)).toBe(35.3147);
    expect(areaSqFt({ mode: 'AREA', value: 450, unit: 'SQ_FT' })).toBe(450);
    expect(roundTo(areaSqFt({ mode: 'AREA', value: 10, unit: 'SQ_M' }), 3)).toBe(107.639);
    expect(areaSqFt({ mode: 'DIMENSIONS', length: 30, width: 15, unit: 'FT' })).toBe(450);
    expect(roundTo(areaSqFt({ mode: 'DIMENSIONS', length: 5, width: 4, unit: 'M' }), 3)).toBe(215.278);
    expect(describeArea({ mode: 'DIMENSIONS', length: 30, width: 15, unit: 'FT' })).toBe('30 ft × 15 ft (450 sq ft)');
    expect(describeArea({ mode: 'AREA', value: 20, unit: 'SQ_M' })).toBe('20 sq m (215.28 sq ft)');
  });

  it('expresses measures in rate-card units and refuses mismatched dimensions', () => {
    expect(measureInUnit({ kind: 'AREA', value: 107.639 }, 'PER_SQ_M')).toBeCloseTo(10, 3);
    expect(measureInUnit({ kind: 'AREA', value: 100 }, 'PER_SQ_FT')).toBe(100);
    expect(measureInUnit({ kind: 'VOLUME', value: 35.3147 }, 'PER_CUBIC_M')).toBeCloseTo(1, 4);
    expect(measureInUnit({ kind: 'LENGTH', value: 10 }, 'PER_RUNNING_FT')).toBe(10);
    expect(measureInUnit({ kind: 'COUNT', value: 3 }, 'PER_PLANT')).toBe(3);
    expect(measureInUnit({ kind: 'LOAD', value: 2 }, 'PER_TRUCKLOAD')).toBe(2);
    expect(measureInUnit({ kind: 'DAYS', value: 2 }, 'PER_DAY')).toBe(2);
    expect(measureInUnit({ kind: 'AREA', value: 100 }, 'PER_PIECE')).toBeNull();
    expect(measureInUnit({ kind: 'COUNT', value: 3 }, 'PER_SQ_FT')).toBeNull();
    expect(measureInUnit({ kind: 'DAYS', value: 1 }, 'PER_HOUR')).toBeNull();
  });
});

describe('product spec parsing', () => {
  it('reads lengths, footprints, volumes and weights only with explicit units', () => {
    expect(parseLengthFt('2 ft')).toBe(2);
    expect(parseLengthFt('18 inch')).toBe(1.5);
    expect(roundTo(parseLengthFt('60 cm') as number, 4)).toBe(1.9685);
    expect(roundTo(parseLengthFt('1.2 metres') as number, 4)).toBe(3.937);
    expect(parseLengthFt('60')).toBeNull();

    expect(roundTo(parseFootprintSqFt('60 x 60 cm') as number, 4)).toBe(3.875);
    expect(roundTo(parseFootprintSqFt('200 x 100 x 60 mm') as number, 4)).toBe(0.2153);
    expect(parseFootprintSqFt('2 ft x 1 ft')).toBe(2);
    expect(parseFootprintSqFt('24 x 24 x 30 inch')).toBeCloseTo(4, 10);
    expect(parseFootprintSqFt('60x60')).toBeNull();
    expect(parseFootprintSqFt('18 inch')).toBeNull();

    expect(parseVolumeCuFt('Approx. 300 cubic ft (mazda truck)')).toBe(300);
    expect(parseVolumeCuFt('1,000 cft')).toBe(1000);
    expect(roundTo(parseVolumeCuFt('1.5 cu m') as number, 3)).toBe(52.972);
    expect(roundTo(parseVolumeCuFt('50 litres') as number, 4)).toBe(1.7657);
    expect(parseVolumeCuFt('Included within Rawalpindi')).toBeNull();

    expect(parseWeightKg('25 kg')).toBe(25);
    expect(parseWeightKg('1 ton')).toBe(1000);
    expect(parseWeightKg('500 g')).toBe(0.5);
    expect(parseWeightKg('heavy')).toBeNull();
  });

  it('finds coverage in supplier specs (explicit coverage first, then the piece size)', () => {
    expect(piecesPerSqFt(readSpecs([{ key: 'Pieces per sq ft', value: '4.5' }]))?.value).toBe(4.5);
    expect(piecesPerSqFt(readSpecs([{ key: 'Coverage', value: '4.5 pcs/sq ft' }]))?.value).toBe(4.5);
    expect(roundTo(piecesPerSqFt(readSpecs([{ key: 'Coverage', value: '50 pieces per sq m' }]))?.value as number, 4)).toBe(4.6452);
    expect(piecesPerSqFt(readSpecs([{ key: 'Coverage per piece', value: '0.25 sq ft' }]))?.value).toBe(4);
    const fromSize = piecesPerSqFt(readSpecs([{ key: 'Colour', value: 'Grey' }, { key: 'Size', value: '200 x 100 x 60 mm' }]));
    expect(roundTo(fromSize?.value as number, 4)).toBe(4.6452);
    expect(fromSize?.source).toBe('Size: 200 x 100 x 60 mm');
    expect(piecesPerSqFt(readSpecs([{ key: 'Thickness', value: '60 mm' }]))).toBeNull();

    expect(pieceLengthFt(readSpecs([{ key: 'Length', value: '2 ft' }]))?.value).toBe(2);
    expect(unitVolumeCuFt(readSpecs([{ key: 'Load', value: 'Approx. 300 cubic ft (mazda truck)' }]))?.value).toBe(300);
    expect(unitWeightKg(readSpecs([{ key: 'Weight', value: '25 kg' }]))?.value).toBe(25);
    expect(readSpecs('not a list' as never)).toEqual([]);
    expect(readSpecs([{ key: 1, value: 'x' }, null, { key: 'Size', value: 60 }] as never)).toEqual([{ key: 'Size', value: '60' }]);
  });

  it('quantifies products from measures, or explains why it cannot', () => {
    const paverPiece = { unit: unit('PER_PIECE', 'pc'), specs: readSpecs([{ key: 'Size', value: '200 x 100 x 60 mm' }]) };
    const area = { kind: 'AREA' as const, value: 21 * SQ_FT_PER_SQ_M };
    const pieces = productQuantity(area, paverPiece, {});
    expect(pieces.ok && Math.round(pieces.quantity)).toBe(1050);

    const unknownPiece = productQuantity(area, { unit: unit('PER_PIECE', 'pc'), specs: [] }, {});
    expect(unknownPiece.ok).toBe(false);

    const bags = { unit: unit('PER_BAG', 'bag'), specs: readSpecs([{ key: 'Weight', value: '25 kg' }]) };
    expect(productQuantity({ kind: 'VOLUME', value: 17.5 }, bags, {}).ok).toBe(false);
    const byWeight = productQuantity({ kind: 'VOLUME', value: 17.5 }, bags, { densityKgPerCuFt: DECORATIVE_STONE_KG_PER_CU_FT });
    expect(byWeight.ok && byWeight.quantity).toBe(31.5);

    const sqFtStone = { unit: unit('PER_SQ_FT', 'sq ft'), specs: [] };
    const fallback = quantifyProduct([{ kind: 'VOLUME', value: 10 }, { kind: 'AREA', value: 60 }], sqFtStone, {});
    expect(fallback.ok && fallback.quantity).toBe(60);
  });
});
