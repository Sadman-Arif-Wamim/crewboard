// The runner's work loop (ADR 0027): claim the oldest waiting job, run it while renewing its
// lease every third of the lease's duration, then complete it or give it back. With nothing to
// claim it waits the idle interval; after failures it backs off exponentially. Every wait has
// jitter, so runners started together do not claim in step.
import type {
  EngineName,
  RunnerProblem,
  StageJobReleaseReason,
  StageJobResult,
} from '@crewboard/domain';
import type { Clock, Random } from '@crewboard/kernel';
import type { ClaimedJob, FencedAnswer, StageJobApi } from './api.ts';
import type { JobHandler, JobResult } from './job-handler.ts';
import { failedRun } from './run-work.ts';

export interface ClaimLoopLog {
  info(details: Record<string, unknown>, message: string): void;
  warn(details: Record<string, unknown>, message: string): void;
  error(details: Record<string, unknown>, message: string): void;
}

export interface ClaimLoopDeps {
  readonly api: StageJobApi;
  readonly handler: JobHandler;
  /** The engines the runner offers, asked before each claim, since one that fails is dropped. */
  readonly engines: () => readonly EngineName[];
  /**
   * Whether a job could be run now, asked before each claim. While it is not so, such as when the
   * sandbox is gone (ADR 0045), nothing is claimed: a job claimed only to be released helps no one.
   */
  readonly isReady?: (signal: AbortSignal) => Promise<boolean>;
  /** Why it is not ready, when only a person can change that: the server is then told. */
  readonly problem?: () => RunnerProblem | null;
  readonly clock: Clock;
  readonly random: Random;
  /** Resolves after `durationMs`; rejects as soon as `signal` aborts. */
  readonly sleep: (durationMs: number, signal: AbortSignal) => Promise<void>;
  readonly log: ClaimLoopLog;
  /** Runs everything done for a claimed job, such as in the job's trace. */
  readonly inJob?: <T>(job: ClaimedJob, work: () => Promise<T>) => Promise<T>;
}

export interface ClaimLoopOptions {
  /** The wait between claims when no job is waiting, before jitter. */
  readonly idlePollMs: number;
  /** The longest wait after failures, before jitter. */
  readonly maxBackoffMs: number;
  /** The wait after the first failure, before jitter. Defaults to 1 second. */
  readonly initialBackoffMs?: number;
}

/** Why the loop ended: it was stopped, or the server no longer knows its credential. */
export type ClaimLoopEnd = 'stopped' | 'revoked';

export interface RunningClaimLoop {
  /** Resolves when the loop ends on its own, as when its credential is revoked. */
  readonly ended: Promise<ClaimLoopEnd>;
  /**
   * Claims nothing more. A job in flight is told to stop, then completed if it finishes anyway
   * or released for another runner if not. Resolves once the loop has ended.
   */
  stop(): Promise<ClaimLoopEnd>;
}

/** Half of `durationMs` plus a random part of the other half: never more, never less than half. */
export function jittered(durationMs: number, random: Random): number {
  return Math.round(durationMs / 2 + (random.nextUint32() / 2 ** 32) * (durationMs / 2));
}

/** The wait after `failures` failures in a row, doubling from the first, capped, with jitter. */
export function backoffMs(
  failures: number,
  random: Random,
  options: { readonly initialMs: number; readonly maxMs: number },
): number {
  return jittered(Math.min(options.maxMs, options.initialMs * 2 ** (failures - 1)), random);
}

/** Never aborts: completing or releasing a job runs on through shutdown, bounded by the SDK's timeout. */
const unstoppable = new AbortController().signal;

type JobEnd = 'done' | 'revoked';

export function startClaimLoop(deps: ClaimLoopDeps, options: ClaimLoopOptions): RunningClaimLoop {
  const { api, handler, clock, random, log } = deps;
  const stopping = new AbortController();
  // A function, not `signal.aborted` inline: stop() changes it while the loop awaits, which the
  // type checker cannot see.
  const isStopping = (): boolean => stopping.signal.aborted;
  const backoff = { initialMs: options.initialBackoffMs ?? 1_000, maxMs: options.maxBackoffMs };

  /** Waits, unless the loop is stopping; a stop ends the wait at once. */
  const wait = (durationMs: number) =>
    deps.sleep(durationMs, stopping.signal).catch(() => undefined);

  /** Logs what a write on the job answered; whether the credential still works. */
  const settled = (job: ClaimedJob, action: string, answer: FencedAnswer): JobEnd => {
    switch (answer.kind) {
      case 'done':
        return 'done';
      case 'lost':
        log.warn(
          { job_id: job.id, code: answer.code },
          `could not ${action} the job: the lease is no longer this runner's`,
        );
        return 'done';
      case 'revoked':
        return 'revoked';
    }
  };

  /**
   * Completes the job. A planner whose agent never proposed a plan has not succeeded, whatever its
   * session said: the server refuses that success, and the job fails instead (ADR 0037).
   */
  async function completed(job: ClaimedJob, result: StageJobResult): Promise<FencedAnswer> {
    const answer = await api.complete(job, result, unstoppable);
    return answer.kind === 'lost' && answer.code === 'PlanNotProposed'
      ? api.complete(
          job,
          {
            ...failedRun('agent_failed', 'The planner finished without proposing a plan.'),
            ...(result.permissions === undefined ? {} : { permissions: result.permissions }),
            ...(result.usage === undefined ? {} : { usage: result.usage }),
          },
          unstoppable,
        )
      : answer;
  }

  const inJob: NonNullable<ClaimLoopDeps['inJob']> = deps.inJob ?? ((_job, run) => run());

  async function work(job: ClaimedJob): Promise<JobEnd> {
    const startedAtMs = clock.nowEpochMs();
    log.info(
      {
        job_id: job.id,
        ...(job.briefId === null ? { ticket_id: job.ticketId } : { brief_id: job.briefId }),
        stage: job.stage,
        attempt: job.attempt,
        engine: job.engine,
        contract_version: job.contract.version,
      },
      'claimed a job',
    );
    // Tells the handler to stop: the lease is lost, the credential stopped working, or the runner
    // is stopping. Renewals go on until the handler returns, so a job that finishes during
    // shutdown can still be completed.
    const interrupt = new AbortController();
    const finished = new AbortController();
    const onStop = () => {
      interrupt.abort();
    };
    stopping.signal.addEventListener('abort', onStop, { once: true });
    const lease = { lost: false, revoked: false };

    const renewEveryMs = Math.max(1, Math.floor(job.leaseDurationMs / 3));
    const renewing = (async () => {
      const ends = finished.signal;
      const isFinished = (): boolean => ends.aborted;
      while (!isFinished()) {
        try {
          await deps.sleep(renewEveryMs, ends);
        } catch {
          return;
        }
        let answer: FencedAnswer;
        try {
          answer = await api.renew(job, ends);
        } catch (error) {
          if (isFinished()) {
            return;
          }
          // The lease may still hold until the next try: renewing every third leaves two.
          log.warn({ err: error, job_id: job.id }, 'could not renew the lease; trying again');
          continue;
        }
        if (answer.kind === 'lost') {
          lease.lost = true;
          log.warn({ job_id: job.id, code: answer.code }, 'lost the lease; stopping the job');
        } else if (answer.kind === 'revoked') {
          lease.revoked = true;
        } else {
          continue;
        }
        interrupt.abort();
        return;
      }
    })();

    let result: JobResult;
    let failed = false;
    try {
      result = await handler.run(job, interrupt.signal);
    } catch (error) {
      log.error({ err: error, job_id: job.id }, 'the job failed to run');
      result = { kind: 'stopped' };
      failed = true;
    }
    finished.abort();
    await renewing;
    stopping.signal.removeEventListener('abort', onStop);

    if (lease.revoked) {
      return 'revoked';
    }
    if (lease.lost) {
      // Another runner may hold it now; writing would only be refused.
      return 'done';
    }
    const durationMs = clock.nowEpochMs() - startedAtMs;
    try {
      if (result.kind === 'finished') {
        const end = settled(job, 'complete', await completed(job, result.result));
        log.info(
          {
            job_id: job.id,
            outcome: result.result.outcome,
            ...(result.result.outcome === 'failed' ? { reason: result.result.reason } : {}),
            duration_ms: durationMs,
          },
          'completed the job',
        );
        return end;
      }
      const reason: StageJobReleaseReason = failed ? 'runner_error' : 'shutdown';
      const end = settled(job, 'release', await api.release(job, reason, unstoppable));
      log.info({ job_id: job.id, reason, duration_ms: durationMs }, 'released the job');
      return end;
    } catch (error) {
      // Its lease runs out and another runner claims it then.
      log.error({ err: error, job_id: job.id }, 'could not complete or release the job');
      return 'done';
    }
  }

  /** Tells the server of a problem while there is one. That it could not is no reason to stop. */
  async function reported(): Promise<JobEnd> {
    const problem = deps.problem?.() ?? null;
    if (problem === null || isStopping()) {
      return 'done';
    }
    try {
      const answer = await api.claim([], stopping.signal, problem);
      return answer.kind === 'revoked' ? 'revoked' : 'done';
    } catch (error) {
      if (!isStopping()) {
        log.warn({ err: error, problem }, 'could not tell the server of this runner’s problem');
      }
      return 'done';
    }
  }

  async function run(): Promise<ClaimLoopEnd> {
    let failures = 0;
    while (!isStopping()) {
      if (deps.isReady !== undefined && !(await deps.isReady(stopping.signal))) {
        if ((await reported()) === 'revoked') {
          return 'revoked';
        }
        await wait(jittered(options.idlePollMs, random));
        continue;
      }
      let answer;
      try {
        answer = await api.claim(deps.engines(), stopping.signal);
      } catch (error) {
        if (isStopping()) {
          break;
        }
        failures += 1;
        const delayMs = backoffMs(failures, random, backoff);
        log.warn(
          { err: error, failures, retry_in_ms: delayMs },
          'could not claim a job; backing off',
        );
        await wait(delayMs);
        continue;
      }
      failures = 0;
      switch (answer.kind) {
        case 'revoked':
          return 'revoked';
        case 'none':
          await wait(jittered(options.idlePollMs, random));
          break;
        case 'claimed':
          if ((await inJob(answer.job, () => work(answer.job))) === 'revoked') {
            return 'revoked';
          }
          break;
      }
    }
    return 'stopped';
  }

  const ended = run();
  return {
    ended,
    stop: () => {
      stopping.abort();
      return ended;
    },
  };
}
