import { createManualClock } from '@crewboard/kernel/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { createReadLimiter, type FeedReadLimiter } from './read-limiter.ts';

const slowWaitMs = 5_000;

let clock: ReturnType<typeof createManualClock>;
let warnings: { details: Record<string, unknown>; message: string }[];
let limiter: FeedReadLimiter;

beforeEach(() => {
  clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  warnings = [];
  limiter = createReadLimiter({
    maxConcurrent: 2,
    clock,
    slowWaitMs,
    log: {
      warn: (details, message) => {
        warnings.push({ details, message });
      },
    },
  });
});

/** Work that runs until the test finishes it. */
function heldWork(name: string, started: string[]) {
  const finish: { resolve?: () => void; reject?: (error: Error) => void } = {};
  const work = () => {
    started.push(name);
    return new Promise<string>((resolve, reject) => {
      finish.resolve = () => {
        resolve(name);
      };
      finish.reject = reject;
    });
  };
  return { work, finish };
}

async function settle(): Promise<void> {
  for (let n = 0; n < 10; n += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const never = new AbortController().signal;

describe('createReadLimiter', () => {
  it('runs at most its limit at once, and the rest in the order they arrived', async () => {
    const started: string[] = [];
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => heldWork(name, started));
    if (a === undefined || b === undefined || c === undefined || d === undefined) {
      throw new Error('Expected four pieces of work.');
    }
    const results = [a, b, c, d].map(({ work }) => limiter.run(never, work));
    await settle();
    expect(started).toEqual(['a', 'b']);

    b.finish.resolve?.();
    await settle();
    expect(started).toEqual(['a', 'b', 'c']);
    a.finish.resolve?.();
    c.finish.resolve?.();
    await settle();
    d.finish.resolve?.();
    expect(await Promise.all(results)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('frees the slot of work that fails', async () => {
    const started: string[] = [];
    const [a, b, c] = ['a', 'b', 'c'].map((name) => heldWork(name, started));
    if (a === undefined || b === undefined || c === undefined) {
      throw new Error('Expected three pieces of work.');
    }
    const failing = limiter.run(never, a.work);
    void limiter.run(never, b.work);
    const third = limiter.run(never, c.work);
    await settle();
    a.finish.reject?.(new Error('Example read failure.'));
    await expect(failing).rejects.toThrow('Example read failure.');
    await settle();
    expect(started).toEqual(['a', 'b', 'c']);
    c.finish.resolve?.();
    expect(await third).toBe('c');
  });

  it('drops a waiter whose signal aborts, without giving it a slot', async () => {
    const started: string[] = [];
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => heldWork(name, started));
    if (a === undefined || b === undefined || c === undefined || d === undefined) {
      throw new Error('Expected four pieces of work.');
    }
    void limiter.run(never, a.work);
    void limiter.run(never, b.work);
    const leaving = new AbortController();
    const left = limiter.run(leaving.signal, c.work);
    void limiter.run(never, d.work);
    leaving.abort(new Error('Example client left.'));
    await expect(left).rejects.toThrow('Example client left.');

    a.finish.resolve?.();
    await settle();
    expect(started).toEqual(['a', 'b', 'd']);
  });

  it('refuses at once a caller whose signal has already aborted', async () => {
    const aborted = AbortSignal.abort(new Error('Example client left.'));
    await expect(limiter.run(aborted, () => Promise.resolve('ran'))).rejects.toThrow(
      'Example client left.',
    );
  });

  it('warns about slow waits at most once a minute, counting the ones in between', async () => {
    const started: string[] = [];
    const holders = Array.from({ length: 2 }, (_, n) => heldWork(`holder${String(n)}`, started));
    for (const holder of holders) {
      void limiter.run(never, holder.work);
    }
    await settle();

    /** Queues one piece of work behind the holders, waits `waitMs`, then lets it run. */
    async function waitBehind(waitMs: number): Promise<void> {
      const queued = limiter.run(never, () => Promise.resolve('queued'));
      await settle();
      clock.advanceMs(waitMs);
      const holder = heldWork('next', started);
      const [first] = holders.splice(0, 1);
      first?.finish.resolve?.();
      await queued;
      // Take the freed slot again, so the next caller queues too.
      void limiter.run(never, holder.work);
      holders.push(holder);
      await settle();
    }

    await waitBehind(slowWaitMs - 1);
    expect(warnings).toEqual([]);

    await waitBehind(slowWaitMs);
    expect(warnings).toEqual([
      {
        details: { waited_ms: slowWaitMs, slow_waits: 1, max_concurrent_reads: 2 },
        message: 'the live feed waited long for a database connection',
      },
    ]);

    await waitBehind(slowWaitMs);
    await waitBehind(slowWaitMs);
    expect(warnings).toHaveLength(1);

    clock.advanceMs(60_000);
    await waitBehind(slowWaitMs);
    expect(warnings).toHaveLength(2);
    expect(warnings[1]?.details['slow_waits']).toBe(3);
  });
});
