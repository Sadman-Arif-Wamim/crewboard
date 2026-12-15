import { describe, expect, it } from 'vitest';
import { checkPageSize, defaultPageSize, maxPageSize, pageOf } from './paging.ts';

const rows = (count: number) => Array.from({ length: count }, (_, index) => ({ id: index + 1 }));

describe('pageOf', () => {
  it.each([1, 2, 3])(
    'continues after the last of %d items when the extra row came back',
    (limit) => {
      expect(pageOf(rows(limit + 1), limit)).toEqual({ items: rows(limit), nextAfterId: limit });
    },
  );

  it('ends a full last page without a next ID', () => {
    expect(pageOf(rows(2), 2)).toStrictEqual({ items: rows(2) });
  });

  it('ends a short or empty page without a next ID', () => {
    expect(pageOf(rows(1), 2)).toStrictEqual({ items: rows(1) });
    expect(pageOf([], 2)).toStrictEqual({ items: [] });
  });
});

describe('checkPageSize', () => {
  it.each([1, defaultPageSize, maxPageSize])('accepts %d', (limit) => {
    expect(() => {
      checkPageSize(limit);
    }).not.toThrow();
  });

  it.each([0, -1, 1.5, Number.NaN, maxPageSize + 1])(
    'refuses %d as a bug in the caller',
    (limit) => {
      expect(() => {
        checkPageSize(limit);
      }).toThrow(new RangeError(`Expected a page size from 1 to 100, got ${String(limit)}.`));
    },
  );

  it('keeps the limits ADR 0024 sets: 50 by default, at most 100', () => {
    expect({ defaultPageSize, maxPageSize }).toEqual({ defaultPageSize: 50, maxPageSize: 100 });
  });
});
