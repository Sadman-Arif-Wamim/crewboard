import {
  defaultRoleLimits,
  defaultRunnerEngines,
  parseCommitId,
  type EngineName,
  type RunnerProblem,
  type StageJobResult,
} from '@crewboard/domain';
import { createManualClock, createSeededRandom } from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import type { ClaimAnswer, ClaimedJob, FencedAnswer, StageJobApi } from './api.ts';
import { backoffMs, jittered, startClaimLoop, type ClaimLoopOptions } from './claim-loop.ts';
import type { JobHandler, JobResult } from './job-handler.ts';
import { failedRun } from './run-work.ts';
import { claimedContract } from './test-support/contract.ts';

const exampleCommit = parseCommitId('c0ffee'.padEnd(40, '0'));
if (!exampleCommit.ok) {
  throw new Error('Expected a valid commit ID.');
}
/** A run that committed one file and has no test command. */
const succeededRun: StageJobResult = {
  outcome: 'succeeded',
  change: { commit: exampleCommit.value, diff: { filesChanged: 1, insertions: 1, deletions: 0 } },
  test: { status: 'not_configured' },
};
/** A handler that fails each job at once. */
const failsEveryJob: JobHandler = {
  run: () =>
    Promise.resolve({ kind: 'finished', result: failedRun('agent_failed', 'Example failure.') }),
};

const options: ClaimLoopOptions = { idlePollMs: 5_000, maxBackoffMs: 8_000 };

const aJob: ClaimedJob = {
  id: '01936d8a-0000-7000-8000-000000000010',
  projectId: '01936d8a-0000-7000-8000-000000000011',
  ticketId: '01936d8a-0000-7000-8000-000000000012',
  briefId: null,
  runId: '01936d8a-0000-7000-8000-000000000013',
  stage: 'build',
  attempt: 1,
  engine: 'sim',
  contract: claimedContract('builder'),
  baseCommit: 'c0ffee'.padEnd(40, '0'),
  baseRunId: null,
  fencingToken: 3,
  leaseDurationMs: 30_000,
  limits: defaultRoleLimits.builder,
  baseTestsPassed: false,
  traceparent: null,
};

interface PendingSleep {
  readonly durationMs: number;
  wake(): void;
}

type Scripted<T> = T | Error;

/** A promise the test settles. */
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/**
 * Runs the loop against a scripted API. Each claim or renewal takes the next scripted answer,
 * `none` or `done` once there are none left. Every wait is handed to the test, which wakes it;
 * waking moves the manual clock on by the wait, so nothing really sleeps.
 */
function aLoop(script: {
  readonly claims?: Scripted<ClaimAnswer>[];
  readonly renewals?: Scripted<FencedAnswer>[];
  readonly completions?: Scripted<FencedAnswer>[];
  readonly handler?: JobHandler;
  readonly engines?: () => readonly EngineName[];
  readonly isReady?: () => Promise<boolean>;
  readonly problem?: () => RunnerProblem | null;
}) {
  const clock = createManualClock({ startEpochMs: Date.UTC(2027, 0, 15, 8) });
  const calls: string[] = [];
  const completed: StageJobResult[] = [];
  const claimed: (readonly EngineName[])[] = [];
  const logs: { readonly level: string; readonly message: string }[] = [];
  const pending: PendingSleep[] = [];
  const waiters: ((sleep: PendingSleep) => void)[] = [];
  const answer = <T>(queue: Scripted<T>[] | undefined, fallback: T): Promise<T> => {
    const next = queue?.shift() ?? fallback;
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  };
  const api: StageJobApi = {
    claim: (engines, _signal, problem) => {
      claimed.push(engines);
      calls.push(problem === undefined ? 'claim' : `report ${problem}`);
      return answer(script.claims, { kind: 'none' });
    },
    renew: (job) => {
      calls.push(`renew ${String(job.fencingToken)}`);
      return answer(script.renewals, { kind: 'done' });
    },
    release: (_job, reason) => {
      calls.push(`release ${reason}`);
      return Promise.resolve({ kind: 'done' });
    },
    complete: (_job, result) => {
      calls.push(`complete ${result.outcome}`);
      completed.push(result);
      return answer(script.completions, { kind: 'done' });
    },
  };
  const log = (level: string) => (_details: Record<string, unknown>, message: string) => {
    logs.push({ level, message });
  };
  const loop = startClaimLoop(
    {
      api,
      handler: script.handler ?? failsEveryJob,
      engines: script.engines ?? (() => defaultRunnerEngines),
      ...(script.isReady === undefined ? {} : { isReady: script.isReady }),
      ...(script.problem === undefined ? {} : { problem: script.problem }),
      clock,
      random: createSeededRandom(7),
      sleep: (durationMs, signal) =>
        new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(new Error('The wait was aborted.'));
            return;
          }
          const sleep: PendingSleep = {
            durationMs,
            wake: () => {
              clock.advanceMs(durationMs);
              resolve();
            },
          };
          // An aborted wait is no longer the test's to wake.
          signal.addEventListener(
            'abort',
            () => {
              const index = pending.indexOf(sleep);
              if (index !== -1) {
                pending.splice(index, 1);
              }
              reject(new Error('The wait was aborted.'));
            },
            { once: true },
          );
          const waiter = waiters.shift();
          if (waiter === undefined) {
            pending.push(sleep);
          } else {
            waiter(sleep);
          }
        }),
      log: { info: log('info'), warn: log('warn'), error: log('error') },
    },
    options,
  );
  /** The next wait the loop starts, once it starts it. */
  const nextSleep = (): Promise<PendingSleep> => {
    const sleep = pending.shift();
    return sleep === undefined
      ? new Promise((resolve) => waiters.push(resolve))
      : Promise.resolve(sleep);
  };
  return {
    completed,
    loop,
    claimed,
    calls,
    logs,
    nextSleep,
    clock,
  };
}

/** A handler the test finishes, which records the signal it was given. */
function aControlledHandler() {
  const result = deferred<JobResult>();
  const seen: { signal?: AbortSignal } = {};
  const handler: JobHandler = {
    run: (_job, signal) => {
      seen.signal = signal;
      return result.promise;
    },
  };
  return { handler, result, seen };
}

describe('jittered and backoffMs', () => {
  it('waits between half and all of the duration', () => {
    const random = createSeededRandom(1);
    for (let n = 0; n < 100; n += 1) {
      const waited = jittered(1_000, random);
      expect(waited).toBeGreaterThanOrEqual(500);
      expect(waited).toBeLessThanOrEqual(1_000);
    }
  });

  it('doubles from the first wait up to the cap', () => {
    const always = { nextUint32: () => 2 ** 32 - 1 };
    const backoff = { initialMs: 1_000, maxMs: 8_000 };
    expect([1, 2, 3, 4, 5].map((failures) => backoffMs(failures, always, backoff))).toEqual([
      1_000, 2_000, 4_000, 8_000, 8_000,
    ]);
  });
});

describe('startClaimLoop', () => {
  it('claims again after the idle interval, with jitter, when no job is waiting', async () => {
    const { loop, calls, nextSleep } = aLoop({});
    const first = await nextSleep();
    expect(first.durationMs).toBeGreaterThanOrEqual(2_500);
    expect(first.durationMs).toBeLessThanOrEqual(5_000);
    first.wake();
    await nextSleep();
    expect(calls).toEqual(['claim', 'claim']);
    expect(await loop.stop()).toBe('stopped');
  });

  it('backs off longer after each failure, and starts over after a success', async () => {
    const failure = new Error('connection refused');
    const { loop, calls, logs, nextSleep } = aLoop({
      claims: [failure, failure, failure, { kind: 'none' }, failure],
    });
    const waits: number[] = [];
    for (let n = 0; n < 5; n += 1) {
      const sleep = await nextSleep();
      waits.push(sleep.durationMs);
      sleep.wake();
    }
    await nextSleep();
    expect(calls).toHaveLength(6);
    // 1, 2 and 4 seconds with jitter, the idle wait, then 1 second again.
    expect(waits[0]).toBeLessThanOrEqual(1_000);
    expect(waits[1]).toBeGreaterThanOrEqual(1_000);
    expect(waits[1]).toBeLessThanOrEqual(2_000);
    expect(waits[2]).toBeGreaterThanOrEqual(2_000);
    expect(waits[2]).toBeLessThanOrEqual(4_000);
    expect(waits[3]).toBeGreaterThanOrEqual(2_500);
    expect(waits[4]).toBeLessThanOrEqual(1_000);
    expect(logs.filter((line) => line.level === 'warn')).toHaveLength(4);
    await loop.stop();
  });

  it('claims nothing while it is not ready, waiting the idle interval, and then goes on', async () => {
    const answers = [false, false, true];
    const { loop, calls, nextSleep } = aLoop({
      isReady: () => Promise.resolve(answers.shift() ?? true),
    });
    for (let n = 0; n < 2; n += 1) {
      const sleep = await nextSleep();
      expect(sleep.durationMs).toBeGreaterThanOrEqual(2_500);
      expect(calls).toEqual([]);
      sleep.wake();
    }
    await nextSleep();
    expect(calls).toEqual(['claim']);
    await loop.stop();
  });

  it('tells the server of a problem while it is not ready, and goes on without an answer', async () => {
    const answers = [false, false, true];
    const { loop, calls, claimed, logs, nextSleep } = aLoop({
      claims: [new Error('Example: the server is away.')],
      isReady: () => Promise.resolve(answers.shift() ?? true),
      problem: () => 'sandbox_outdated',
    });
    for (let n = 0; n < 2; n += 1) {
      (await nextSleep()).wake();
    }
    await nextSleep();
    expect(calls).toEqual(['report sandbox_outdated', 'report sandbox_outdated', 'claim']);
    expect(claimed).toEqual([[], [], defaultRunnerEngines]);
    expect(logs.filter((line) => line.level === 'warn')).toHaveLength(1);
    await loop.stop();
  });

  it('ends when its credential is refused while it reports a problem', async () => {
    const { loop } = aLoop({
      claims: [{ kind: 'revoked' }],
      isReady: () => Promise.resolve(false),
      problem: () => 'sandbox_outdated',
    });
    expect(await loop.ended).toBe('revoked');
  });

  it('completes a job its handler fails, with the handler’s result', async () => {
    const { loop, calls, logs } = aLoop({ claims: [{ kind: 'claimed', job: aJob }] });
    await expect.poll(() => calls).toEqual(['claim', 'complete failed', 'claim']);
    expect(logs).toContainEqual({ level: 'info', message: 'completed the job' });
    await loop.stop();
  });

  it('fails a planner’s job whose success the server refuses for want of a plan', async () => {
    const permissions = { allowed: 3, refused: 1 };
    const { loop, calls, completed } = aLoop({
      claims: [{ kind: 'claimed', job: { ...aJob, ticketId: null, briefId: aJob.ticketId } }],
      completions: [{ kind: 'lost', code: 'PlanNotProposed' }],
      handler: {
        run: () => Promise.resolve({ kind: 'finished', result: { ...succeededRun, permissions } }),
      },
    });
    await expect
      .poll(() => calls)
      .toEqual(['claim', 'complete succeeded', 'complete failed', 'claim']);
    expect(completed.map((result) => result.permissions)).toEqual([permissions, permissions]);
    await loop.stop();
  });

  it('names the engines the runner has at each claim, down to none', async () => {
    let engines = defaultRunnerEngines;
    const { loop, claimed } = aLoop({
      claims: [{ kind: 'claimed', job: aJob }],
      engines: () => engines,
      handler: {
        run: () => {
          engines = [];
          return Promise.resolve({
            kind: 'finished',
            result: failedRun('engine_unavailable', 'The engine sim could not start.'),
          });
        },
      },
    });
    await expect.poll(() => claimed).toEqual([['sim'], []]);
    await loop.stop();
  });

  it('renews the lease every third of its duration while the job runs', async () => {
    const { handler, result } = aControlledHandler();
    const { loop, calls, nextSleep, clock } = aLoop({
      claims: [{ kind: 'claimed', job: aJob }],
      handler,
    });
    const started = clock.nowEpochMs();
    for (let n = 0; n < 3; n += 1) {
      const renewal = await nextSleep();
      expect(renewal.durationMs).toBe(10_000);
      renewal.wake();
    }
    await nextSleep().then((sleep) => {
      expect(sleep.durationMs).toBe(10_000);
    });
    result.resolve({ kind: 'finished', result: succeededRun });
    await nextSleep();
    expect(clock.nowEpochMs() - started).toBe(30_000);
    expect(calls).toEqual([
      'claim',
      'renew 3',
      'renew 3',
      'renew 3',
      'complete succeeded',
      'claim',
    ]);
    await loop.stop();
  });

  it('keeps renewing after a failed renewal, which the next may make up for', async () => {
    const { handler, result } = aControlledHandler();
    const { loop, calls, nextSleep } = aLoop({
      claims: [{ kind: 'claimed', job: aJob }],
      renewals: [new Error('timed out')],
      handler,
    });
    (await nextSleep()).wake();
    (await nextSleep()).wake();
    await nextSleep();
    result.resolve({ kind: 'finished', result: succeededRun });
    await nextSleep();
    expect(calls).toEqual(['claim', 'renew 3', 'renew 3', 'complete succeeded', 'claim']);
    await loop.stop();
  });

  it('stops the job when the lease is lost, and writes nothing more for it', async () => {
    const { handler, result, seen } = aControlledHandler();
    const { loop, calls, nextSleep } = aLoop({
      claims: [{ kind: 'claimed', job: aJob }],
      renewals: [{ kind: 'lost', code: 'StaleLease' }],
      handler,
    });
    (await nextSleep()).wake();
    await expect.poll(() => seen.signal?.aborted).toBe(true);
    result.resolve({ kind: 'stopped' });
    await nextSleep();
    expect(calls).toEqual(['claim', 'renew 3', 'claim']);
    await loop.stop();
  });

  it('releases a job its handler stops for shutdown, then ends', async () => {
    const { handler, result, seen } = aControlledHandler();
    const { loop, calls, nextSleep } = aLoop({ claims: [{ kind: 'claimed', job: aJob }], handler });
    await nextSleep();
    const stopped = loop.stop();
    expect(seen.signal?.aborted).toBe(true);
    result.resolve({ kind: 'stopped' });
    expect(await stopped).toBe('stopped');
    expect(calls).toEqual(['claim', 'release shutdown']);
  });

  it('completes a job that finishes during shutdown, renewing until it does', async () => {
    const { handler, result } = aControlledHandler();
    const { loop, calls, nextSleep } = aLoop({ claims: [{ kind: 'claimed', job: aJob }], handler });
    const renewal = await nextSleep();
    const stopped = loop.stop();
    renewal.wake();
    await nextSleep();
    result.resolve({ kind: 'finished', result: succeededRun });
    expect(await stopped).toBe('stopped');
    expect(calls).toEqual(['claim', 'renew 3', 'complete succeeded']);
  });

  it('releases a job whose handler throws, as the runner’s error', async () => {
    const { handler, result } = aControlledHandler();
    const { loop, calls, logs, nextSleep } = aLoop({
      claims: [{ kind: 'claimed', job: aJob }],
      handler,
    });
    await nextSleep();
    result.reject(new Error('git is missing'));
    await expect.poll(() => calls).toContain('release runner_error');
    expect(logs).toContainEqual({ level: 'error', message: 'the job failed to run' });
    await loop.stop();
  });

  it('ends when the server no longer knows its credential', async () => {
    const { loop, calls } = aLoop({ claims: [{ kind: 'revoked' }] });
    expect(await loop.ended).toBe('revoked');
    expect(calls).toEqual(['claim']);
  });

  it('ends when a renewal finds the credential revoked, writing nothing for the job', async () => {
    const { handler, result, seen } = aControlledHandler();
    const { loop, calls, nextSleep } = aLoop({
      claims: [{ kind: 'claimed', job: aJob }],
      renewals: [{ kind: 'revoked' }],
      handler,
    });
    (await nextSleep()).wake();
    await expect.poll(() => seen.signal?.aborted).toBe(true);
    result.resolve({ kind: 'stopped' });
    expect(await loop.ended).toBe('revoked');
    expect(calls).toEqual(['claim', 'renew 3']);
  });

  it('stops at once while it waits, claiming nothing more', async () => {
    const { loop, calls, nextSleep } = aLoop({});
    await nextSleep();
    expect(await loop.stop()).toBe('stopped');
    expect(calls).toEqual(['claim']);
  });
});
