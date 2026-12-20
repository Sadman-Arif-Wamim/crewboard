import { describe, expect, it } from 'vitest';
import { durationMs, shifts } from './flip.ts';

describe('shifts', () => {
  it('sends each moved card from its old place to its new one', () => {
    const before = new Map([
      ['moved', { x: 0, y: 40 }],
      ['still', { x: 0, y: 0 }],
      ['gone', { x: 0, y: 80 }],
    ]);
    const after = new Map([
      ['moved', { x: 284, y: 0 }],
      ['still', { x: 0, y: 0 }],
      ['new', { x: 284, y: 40 }],
    ]);
    expect(shifts(before, after)).toEqual([{ id: 'moved', dx: -284, dy: 40 }]);
  });
});

describe('durationMs', () => {
  it('reads milliseconds and seconds, and nothing else', () => {
    expect(durationMs(' 260ms')).toBe(260);
    expect(durationMs('.26s')).toBe(260);
    expect(durationMs('')).toBe(0);
    expect(durationMs('fast')).toBe(0);
  });
});
