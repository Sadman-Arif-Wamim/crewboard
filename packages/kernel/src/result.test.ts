import fc from 'fast-check';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  andThen,
  assertNever,
  combine,
  err,
  map,
  mapError,
  match,
  ok,
  type Result,
} from './result.ts';

const aResult: fc.Arbitrary<Result<number, string>> = fc.oneof(
  fc.integer().map((value) => ok(value)),
  fc.string().map((error) => err(error)),
);
const aNumberFunction = fc.func(fc.integer());
const aStringFunction = fc.func(fc.string());
const aChainedFunction = fc.func(aResult);

describe('Result', () => {
  describe('constructors', () => {
    it('wraps a value as a success', () => {
      expect(ok(1)).toEqual({ ok: true, value: 1 });
    });

    it('wraps an error as a failure', () => {
      expect(err('boom')).toEqual({ ok: false, error: 'boom' });
    });
  });

  describe('map', () => {
    it('transforms the value of a success', () => {
      expect(map(ok(2), (value) => value * 10)).toEqual(ok(20));
    });

    it('leaves a failure untouched and does not call the transform', () => {
      const failure = err('boom');
      let calls = 0;
      expect(
        map(failure, () => {
          calls += 1;
          return 0;
        }),
      ).toBe(failure);
      expect(calls).toBe(0);
    });

    it('obeys the identity law', () => {
      fc.assert(
        fc.property(aResult, (result) => {
          expect(map(result, (value) => value)).toEqual(result);
        }),
      );
    });

    it('obeys the composition law', () => {
      fc.assert(
        fc.property(aResult, aNumberFunction, aNumberFunction, (result, f, g) => {
          expect(map(result, (value) => g(f(value)))).toEqual(map(map(result, f), g));
        }),
      );
    });
  });

  describe('mapError', () => {
    it('transforms the error of a failure', () => {
      expect(mapError(err('boom'), (error) => error.length)).toEqual(err(4));
    });

    it('leaves a success untouched', () => {
      const success = ok(1);
      expect(mapError(success, () => 'never')).toBe(success);
    });

    it('obeys the identity and composition laws', () => {
      fc.assert(
        fc.property(aResult, aStringFunction, aStringFunction, (result, f, g) => {
          expect(mapError(result, (error) => error)).toEqual(result);
          expect(mapError(result, (error) => g(f(error)))).toEqual(
            mapError(mapError(result, f), g),
          );
        }),
      );
    });
  });

  describe('andThen', () => {
    it('chains a step that succeeds', () => {
      expect(andThen(ok(2), (value) => ok(value + 1))).toEqual(ok(3));
    });

    it('chains a step that fails', () => {
      expect(andThen(ok(2), () => err('later'))).toEqual(err('later'));
    });

    it('stops at the first failure without running the next step', () => {
      let calls = 0;
      const result = andThen(err('first'), () => {
        calls += 1;
        return ok(0);
      });
      expect(result).toEqual(err('first'));
      expect(calls).toBe(0);
    });

    it('obeys left identity: chaining onto ok(a) is calling the step with a', () => {
      fc.assert(
        fc.property(fc.integer(), aChainedFunction, (value, step) => {
          expect(andThen(ok(value), step)).toEqual(step(value));
        }),
      );
    });

    it('obeys right identity: chaining ok changes nothing', () => {
      fc.assert(
        fc.property(aResult, (result) => {
          expect(andThen(result, (value) => ok(value))).toEqual(result);
        }),
      );
    });

    it('obeys associativity', () => {
      fc.assert(
        fc.property(aResult, aChainedFunction, aChainedFunction, (result, f, g) => {
          expect(andThen(andThen(result, f), g)).toEqual(
            andThen(result, (value) => andThen(f(value), g)),
          );
        }),
      );
    });
  });

  describe('combine', () => {
    it('collects every value in order', () => {
      expect(combine([ok(1), ok(2), ok(3)])).toEqual(ok([1, 2, 3]));
    });

    it('returns the first error', () => {
      expect(combine([ok(1), err('second'), err('third')])).toEqual(err('second'));
    });

    it('turns an empty list into an empty success', () => {
      expect(combine([])).toEqual(ok([]));
    });

    it('keeps the type of each tuple element', () => {
      const combined = combine([ok(1), ok('two')]);
      expectTypeOf(combined).toEqualTypeOf<Result<readonly [number, string], never>>();
    });

    it('succeeds exactly when every result succeeds, keeping order', () => {
      fc.assert(
        fc.property(fc.array(aResult), (results) => {
          const firstFailure = results.find((result) => !result.ok);
          const expected =
            firstFailure ?? ok(results.flatMap((result) => (result.ok ? [result.value] : [])));
          expect(combine(results)).toEqual(expected);
        }),
      );
    });
  });

  describe('match', () => {
    it('handles a success', () => {
      expect(match(ok(2), { ok: (value) => `value ${String(value)}`, err: () => 'error' })).toBe(
        'value 2',
      );
    });

    it('handles a failure', () => {
      expect(match(err('boom'), { ok: () => 'value', err: (error) => `error ${error}` })).toBe(
        'error boom',
      );
    });
  });
});

describe('assertNever', () => {
  it('throws with the unexpected value when a value escapes its type', () => {
    // Safe: simulates data that broke its declared type at runtime.
    expect(() => assertNever('rogue' as never)).toThrow('Unhandled variant: "rogue"');
  });

  it('makes a switch that misses a case fail to compile', () => {
    type Lane = 'build' | 'test';
    const describeLane = (lane: Lane): string => {
      // eslint-disable-next-line @typescript-eslint/switch-exhaustiveness-check -- incomplete on purpose; the compiler must catch it.
      switch (lane) {
        case 'build':
          return 'Build';
        default:
          // @ts-expect-error 'test' is unhandled, so `lane` is not `never` here.
          return assertNever(lane);
      }
    };
    expect(describeLane('build')).toBe('Build');
  });
});
