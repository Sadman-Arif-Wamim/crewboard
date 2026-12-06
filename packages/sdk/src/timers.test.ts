import { describe, expect, it } from 'vitest';
import { abortReason, systemTimers } from './timers.ts';

describe('abortReason', () => {
  it("returns the signal's reason when it is an error", () => {
    const reason = new Error('example reason');
    expect(abortReason(AbortSignal.abort(reason))).toBe(reason);
  });

  it('wraps a reason that is not an error in an AbortError', () => {
    expect(abortReason(AbortSignal.abort('example reason'))).toMatchObject({ name: 'AbortError' });
  });
});

describe('systemTimers.sleep', () => {
  it('rejects at once when the signal has already aborted', async () => {
    const reason = new Error('example abort');
    await expect(systemTimers.sleep(60_000, AbortSignal.abort(reason))).rejects.toBe(reason);
  });

  it('rejects as soon as the signal aborts, without waiting out the delay', async () => {
    const controller = new AbortController();
    const sleeping = systemTimers.sleep(60_000, controller.signal);
    const reason = new Error('example abort');
    controller.abort(reason);
    await expect(sleeping).rejects.toBe(reason);
  });
});
