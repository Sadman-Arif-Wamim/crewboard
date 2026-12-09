import { getEventListeners } from 'node:events';
import { describe, expect, it } from 'vitest';
import { withAbortSignal } from './abort-signal.ts';

/** Resolves once `signal` aborts, with its reason. */
function reasonOf(signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => {
      resolve(signal.reason);
    });
  });
}

describe('withAbortSignal', () => {
  it('aborts at once, with the reason, when the caller has already aborted', async () => {
    const caller = new AbortController();
    const reason = new Error('Already cancelled.');
    caller.abort(reason);

    const seen = await withAbortSignal(caller.signal, (signal) =>
      Promise.resolve({ aborted: signal.aborted, reason: signal.reason as unknown }),
    );

    expect(seen).toEqual({ aborted: true, reason });
    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
  });

  it('aborts with the reason when the caller aborts during the work', async () => {
    const caller = new AbortController();
    const reason = new Error('Cancelled meanwhile.');

    const seen = await withAbortSignal(caller.signal, (signal) => {
      const aborted = reasonOf(signal);
      expect(signal.aborted).toBe(false);
      caller.abort(reason);
      return aborted;
    });

    expect(seen).toBe(reason);
  });

  it('removes its listener when the work resolves or rejects, so a long-lived signal collects none', async () => {
    const caller = new AbortController();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await withAbortSignal(caller.signal, () => {
        expect(getEventListeners(caller.signal, 'abort')).toHaveLength(1);
        return Promise.resolve();
      });
      await expect(
        withAbortSignal(caller.signal, () => Promise.reject(new Error('The query failed.'))),
      ).rejects.toThrow('The query failed.');
    }

    expect(getEventListeners(caller.signal, 'abort')).toHaveLength(0);
  });

  it('returns what the work resolves with', async () => {
    const caller = new AbortController();

    expect(await withAbortSignal(caller.signal, () => Promise.resolve(42))).toBe(42);
  });
});
