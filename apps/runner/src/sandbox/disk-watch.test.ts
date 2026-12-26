import { describe, expect, it } from 'vitest';
import {
  defaultMaxDiskBytes,
  minFreeDiskBytes,
  parseMaxDiskBytes,
  totalOfDu,
  watchDisk,
} from './disk-watch.ts';

const gib = 1024 ** 3;
const plenty = 100 * gib;

/**
 * A disk on a clock of its own. Each measurement takes `measureMs` and answers the next of `held`,
 * the last one again and again; it gives up after a simulated minute.
 */
async function watched(options: {
  readonly held?: readonly (number | undefined)[];
  readonly free?: (nowMs: number) => number;
  readonly measureMs?: number;
}) {
  const { held = [0], free = () => plenty, measureMs = 0 } = options;
  let nowMs = 0;
  const measuredAt: number[] = [];
  const stopped: string[] = [];
  const timers: { readonly atMs: number; readonly wake: () => void }[] = [];
  const sleep = (ms: number) =>
    new Promise<void>((wake) => {
      timers.push({ atMs: nowMs + ms, wake });
    });
  const end = watchDisk(
    {
      measure: async () => {
        measuredAt.push(nowMs);
        const answer = held[Math.min(measuredAt.length, held.length) - 1];
        await sleep(measureMs);
        return answer;
      },
      free: () => Promise.resolve(free(nowMs)),
      nowMs: () => nowMs,
      wait: sleep,
    },
    10 * gib,
    (why) => stopped.push(why),
  );
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  while (nowMs < 60_000 && stopped.length === 0) {
    timers.sort((a, b) => a.atMs - b.atMs);
    const next = timers.shift();
    if (next === undefined) {
      break;
    }
    nowMs = next.atMs;
    next.wake();
    await settle();
  }
  end();
  return { stopped, stoppedAtMs: nowMs, measuredAt };
}

describe('watchDisk', () => {
  it('lets a program hold as much as the limit, and stops it past that', async () => {
    expect((await watched({ held: [10 * gib] })).stopped).toEqual([]);
    expect(await watched({ held: [gib, 10 * gib + 1] })).toMatchObject({
      stopped: ["Stopped: the job's files take 10 GiB, and at most 10 GiB is allowed."],
      stoppedAtMs: 4_000,
    });
  });

  it('stops it within a second when the disk is nearly full, whoever filled it', async () => {
    const free = (nowMs: number) => (nowMs < 3_000 ? minFreeDiskBytes : minFreeDiskBytes - 1);
    expect(await watched({ free })).toMatchObject({
      stopped: ["Stopped: less than 2 GiB is free on the sandbox's disk."],
      stoppedAtMs: 3_000,
    });
  });

  it('waits longer after a slow measurement, but never more than half a minute', async () => {
    expect((await watched({ measureMs: 1_000 })).measuredAt.slice(0, 3)).toEqual([
      2_000, 7_000, 12_000,
    ]);
    expect((await watched({ measureMs: 20_000 })).measuredAt.slice(0, 2)).toEqual([2_000, 52_000]);
  });

  it('stops a program that keeps it from measuring, but forgives a failure or two', async () => {
    const missed = await watched({ held: [undefined, undefined, 0, undefined, undefined, 0] });
    expect(missed.stopped).toEqual([]);
    expect((await watched({ held: [undefined] })).stopped).toEqual([
      "Stopped: the disk that the job's files take could not be measured.",
    ]);
  });

  it('counts a disk that cannot be read as full', async () => {
    const free = () => {
      throw new Error('Example: unreadable.');
    };
    expect((await watched({ free })).stopped).toEqual([
      "Stopped: the sandbox's disk could not be read.",
    ]);
  });
});

describe('the operator’s limit', () => {
  it('is a whole number of bytes, or the default', () => {
    expect(parseMaxDiskBytes(undefined)).toBe(defaultMaxDiskBytes);
    expect(parseMaxDiskBytes('')).toBe(defaultMaxDiskBytes);
    expect(parseMaxDiskBytes('1048576')).toBe(1_048_576);
    for (const wrong of ['0', '-1', '10GB', '1.5', '9'.repeat(20)]) {
      expect(parseMaxDiskBytes(wrong)).toBeUndefined();
    }
  });
});

describe('totalOfDu', () => {
  it('takes the sum, and nothing from output without one', () => {
    expect(totalOfDu('4096\t/job\n8192\t/setup\n12288\ttotal\n')).toBe(12_288);
    expect(totalOfDu('4096\t/job\n')).toBeUndefined();
  });
});
