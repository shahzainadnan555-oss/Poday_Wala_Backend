import { beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../../src/lib/db';
import { formatInvoiceNumber, generateRef, isRef, karachiYear, nextInvoiceNumber, withUniqueRef } from '../../src/lib/refs';
import { createUser, getCity, resetDb } from '../helpers';

describe('references', () => {
  it('generates PW-<PREFIX>-XXXXXX refs from an unambiguous alphabet', () => {
    const refs = Array.from({ length: 300 }, () => generateRef('ORD'));
    for (const ref of refs) {
      expect(ref).toMatch(/^PW-ORD-[0-9A-HJKMNP-TV-Z]{6}$/);
      expect(ref.slice(7)).not.toMatch(/[ILOU]/);
    }
    expect(new Set(refs).size).toBe(refs.length);
    expect(generateRef('PAY')).toMatch(/^PW-PAY-/);
  });

  it('validates refs', () => {
    expect(isRef('PW-ORD-7K3D9Q')).toBe(true);
    expect(isRef('PW-ORD-7K3D9Q', 'ORD')).toBe(true);
    expect(isRef('PW-ORD-7K3D9Q', 'PRJ')).toBe(false);
    expect(isRef('PW-ORD-7K3D9I')).toBe(false);
    expect(isRef('ORD-7K3D9Q')).toBe(false);
  });

  it('formats invoice numbers', () => {
    expect(formatInvoiceNumber(2026, 123)).toBe('PW-INV-2026-000123');
  });

  it('uses the Pakistan (UTC+5) calendar year', () => {
    expect(karachiYear(new Date('2026-12-31T18:59:00Z'))).toBe(2026);
    expect(karachiYear(new Date('2026-12-31T19:00:00Z'))).toBe(2027);
  });

  describe('database-backed sequences', () => {
    beforeEach(async () => {
      await resetDb();
    });

    it('numbers invoices sequentially per year and gap-free on rollback', async () => {
      const at = new Date('2026-11-21T10:00:00Z');
      const first = await prisma.$transaction((tx) => nextInvoiceNumber(tx, at));
      const second = await prisma.$transaction((tx) => nextInvoiceNumber(tx, at));
      expect([first, second]).toEqual(['PW-INV-2026-000001', 'PW-INV-2026-000002']);

      await expect(
        prisma.$transaction(async (tx) => {
          await nextInvoiceNumber(tx, at);
          throw new Error('payment failed');
        }),
      ).rejects.toThrow('payment failed');
      expect(await prisma.$transaction((tx) => nextInvoiceNumber(tx, at))).toBe('PW-INV-2026-000003');
      expect(await prisma.$transaction((tx) => nextInvoiceNumber(tx, new Date('2027-01-02T00:00:00Z')))).toBe('PW-INV-2027-000001');
    });

    it('withUniqueRef retries when the ref already exists', async () => {
      const customer = await createUser();
      const city = await getCity();
      const taken = 'PW-PRJ-AAAAAA';
      await prisma.project.create({ data: { ref: taken, customerId: customer.id, title: 'Existing', cityId: city.id } });

      let attempts = 0;
      const project = await withUniqueRef('PRJ', (ref) => {
        attempts += 1;
        return prisma.project.create({ data: { ref: attempts === 1 ? taken : ref, customerId: customer.id, title: 'New', cityId: city.id } });
      });
      expect(attempts).toBe(2);
      expect(project.ref).not.toBe(taken);
      expect(isRef(project.ref, 'PRJ')).toBe(true);
    });
  });
});
