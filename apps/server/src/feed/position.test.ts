import { describe, expect, it } from 'vitest';
import { feedStart } from './position.ts';

describe('feedStart', () => {
  it('starts after the latest event when no position is given', () => {
    expect(feedStart({ lastEventId: undefined, after: undefined })).toEqual({
      ok: true,
      value: { kind: 'latest' },
    });
  });

  it('starts after ?after on a first connection', () => {
    expect(feedStart({ lastEventId: undefined, after: '0' })).toEqual({
      ok: true,
      value: { kind: 'after', seq: 0 },
    });
  });

  it('lets Last-Event-ID win over ?after', () => {
    expect(feedStart({ lastEventId: '42', after: '7' })).toEqual({
      ok: true,
      value: { kind: 'after', seq: 42 },
    });
  });

  it.each(['', ' 1', '01', '+1', '-1', '1.0', '1e3', 'abc', '99999999999999999'])(
    'refuses %j',
    (value) => {
      expect(feedStart({ lastEventId: value, after: undefined })).toMatchObject({
        ok: false,
        error: { code: 'InvalidFeedPosition' },
      });
      expect(feedStart({ lastEventId: undefined, after: value })).toMatchObject({
        ok: false,
        error: { code: 'InvalidFeedPosition' },
      });
    },
  );

  it('refuses an invalid Last-Event-ID even when ?after is valid', () => {
    const start = feedStart({ lastEventId: 'x', after: '3' });
    expect(start.ok ? '' : start.error.message).toContain('Last-Event-ID');
  });

  it('accepts the largest safe integer', () => {
    expect(feedStart({ lastEventId: String(Number.MAX_SAFE_INTEGER), after: undefined })).toEqual({
      ok: true,
      value: { kind: 'after', seq: Number.MAX_SAFE_INTEGER },
    });
  });
});
