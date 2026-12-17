import { describe, expect, it } from 'vitest';
import { createGitSlots } from './git-slots.ts';

describe('createGitSlots', () => {
  it('hands out at most its number of slots, and takes each back once', () => {
    const slots = createGitSlots(2);
    const first = slots.tryAcquire();
    const second = slots.tryAcquire();
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(slots.tryAcquire()).toBeUndefined();

    first?.();
    first?.();
    expect(slots.tryAcquire()).toBeDefined();
    expect(slots.tryAcquire()).toBeUndefined();
  });
});
