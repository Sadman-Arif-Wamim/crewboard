import { describe, expect, expectTypeOf, it } from 'vitest';
import { domainError, type DomainError, type ModuleFailures } from './errors.ts';
import type { Err, Result } from './result.ts';

describe('domainError', () => {
  it('builds an error value with its code and message', () => {
    expect(domainError('TicketNotReady', 'Blockers are not done.')).toEqual({
      code: 'TicketNotReady',
      message: 'Blockers are not done.',
    });
  });

  it('keeps the literal type of the code', () => {
    expectTypeOf(domainError('CycleDetected', 'x')).toEqualTypeOf<DomainError<'CycleDetected'>>();
  });
});

describe('ModuleFailures', () => {
  interface NotFound extends DomainError<'NotFound'> {
    readonly id: string;
  }
  type Expired = DomainError<'Expired'>;

  // A stand-in for `typeof` a namespace import.
  interface FakeModule {
    readonly find: (id: string) => Result<number, NotFound>;
    readonly renew: () => Result<void, NotFound | Expired>;
    readonly Token: { readonly parse: (input: unknown) => Result<string, Expired> };
    readonly wrap: <E>(error: E) => Err<E>;
    readonly fail: () => Result<void, string>;
    readonly describe: (value: number) => string;
    readonly Colours: { readonly Red: 'red' };
    readonly version: 3;
  }

  it('collects the domain errors of top-level and nested functions, and nothing else', () => {
    expectTypeOf<ModuleFailures<FakeModule>>().toEqualTypeOf<NotFound | Expired>();
  });

  it('is never for a module without failures', () => {
    expectTypeOf<ModuleFailures<{ readonly add: (a: number) => number }>>().toBeNever();
  });
});
