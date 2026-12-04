import { describe, expect, expectTypeOf, it } from 'vitest';
import { domainError, type DomainError } from './errors.ts';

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
