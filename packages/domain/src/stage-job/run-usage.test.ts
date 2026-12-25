import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { maxReportedTokens, tokenTotalsOf } from './run-usage.ts';

const none = { total: null, input: null, cachedInput: null, cachedWrite: null, output: null };

describe('tokenTotalsOf', () => {
  it('keeps whole numbers up to the cap, zero included', () => {
    expect(tokenTotalsOf({ input: 0, output: maxReportedTokens })).toEqual({
      ...none,
      input: 0,
      output: maxReportedTokens,
    });
  });

  it('ignores one bad number and keeps the others', () => {
    expect(tokenTotalsOf({ total: -1, input: 12, output: 3.5 })).toEqual({ ...none, input: 12 });
  });

  it('answers nothing when no number can be believed', () => {
    for (const bad of [-1, 0.5, maxReportedTokens + 1, Infinity, NaN, '12', null, {}, [3]]) {
      expect(tokenTotalsOf({ total: bad, output: bad })).toBeNull();
    }
    expect(tokenTotalsOf({})).toBeNull();
  });

  it('never answers a number that is not whole, or is outside the range', () => {
    fc.assert(
      fc.property(fc.anything(), fc.anything(), (input, output) => {
        for (const value of Object.values(tokenTotalsOf({ input, output }) ?? {})) {
          expect(
            value === null || (Number.isInteger(value) && value >= 0 && value <= maxReportedTokens),
          ).toBe(true);
        }
      }),
    );
  });
});
