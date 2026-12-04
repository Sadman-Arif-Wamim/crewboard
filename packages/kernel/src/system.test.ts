import { describe, expect, it } from 'vitest';
import { parseUuid } from './ids.ts';
import { systemClock, systemIdGenerator, systemRandom } from './system.ts';

describe('systemClock', () => {
  it('reads the real time', () => {
    const before = Date.now();
    const now = systemClock.nowEpochMs();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });
});

describe('systemRandom', () => {
  it('returns unsigned 32-bit integers that vary', () => {
    const values = Array.from({ length: 32 }, () => systemRandom.nextUint32());
    for (const value of values) {
      expect(Number.isInteger(value) && value >= 0 && value <= 0xffffffff).toBe(true);
    }
    expect(new Set(values).size).toBeGreaterThan(1);
  });
});

describe('systemIdGenerator', () => {
  it('returns distinct valid UUIDv7s stamped with the current time', () => {
    const before = Date.now();
    const first = systemIdGenerator.next();
    const second = systemIdGenerator.next();
    expect(parseUuid(first).ok).toBe(true);
    expect(first).not.toBe(second);
    const stampedMs = Number.parseInt(first.replaceAll('-', '').slice(0, 12), 16);
    expect(stampedMs).toBeGreaterThanOrEqual(before);
    expect(stampedMs).toBeLessThanOrEqual(Date.now());
  });
});
