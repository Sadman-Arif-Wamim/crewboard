import { retryDelayMs, type OutboxBacklog, type OutboxBatchOutcome } from '@crewboard/db';
import { assertNever, type Clock, type OrgId, type Random } from '@crewboard/kernel';

// Delivers the outbox (ADR 0021). Organizations are served one after another, one batch each per
// round, oldest backlog first. One that fails backs off on its own, so it never holds back the
// rest; any number of dispatchers can run, because a batch claims its organization first.

export interface OutboxDispatcherLog {
  warn(details: Record<string, unknown>, message: string): void;
  error(details: Record<string, unknown>, message: string): void;
}

export interface OutboxDispatcherDeps {
  /** Organizations with undelivered events, oldest backlog first. */
  readonly backlog: (options: {
    readonly maxOrgs: number;
    readonly signal: AbortSignal;
  }) => Promise<readonly OutboxBacklog[]>;
  /** Delivers one batch of the organization's events; aborting rolls the batch back. */
  readonly deliverBatch: (orgId: OrgId, signal: AbortSignal) => Promise<OutboxBatchOutcome>;
  readonly clock: Clock;
  /** Spreads retries out, so organizations that failed together do not retry in step. */
  readonly random: Random;
  /** Resolves after `durationMs`; rejects as soon as `signal` aborts. */
  readonly sleep: (durationMs: number, signal: AbortSignal) => Promise<void>;
  readonly log: OutboxDispatcherLog;
}

export interface OutboxDispatcherOptions {
  /** The wait between rounds when no batch came back full. */
  readonly pollIntervalMs: number;
  /** After `stop()`, how long a batch in flight may run before it is aborted and rolled back. */
  readonly drainTimeoutMs: number;
  /** The most organizations one round serves. Defaults to 100. */
  readonly maxOrgsPerRound?: number;
  /** The longest one batch may take, consumers included. Defaults to 30 seconds. */
  readonly batchTimeoutMs?: number;
  /** The wait after an organization's first failure, before jitter. Defaults to 1 second. */
  readonly initialRetryDelayMs?: number;
  /** The longest wait between an organization's retries, before jitter. Defaults to 1 minute. */
  readonly maxRetryDelayMs?: number;
}

export interface RunningDispatcher {
  /**
   * Starts no new batch, lets the one in flight finish until the drain deadline, then aborts it;
   * resolves once the loop has stopped.
   */
  stop(): Promise<void>;
  /**
   * Starts the next round now instead of after the wait, as when a notification says events are
   * waiting. Wakes that arrive during a round add one round after it, however many there are.
   * Organizations that are backing off still wait.
   */
  wake(): void;
}

interface Retry {
  readonly attempt: number;
  readonly retryAtMs: number;
}

function checkPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`Expected ${name} to be a positive integer, got ${String(value)}.`);
  }
}

/** Starts the dispatcher loop: a round now, then one after every wait, until stopped. */
export function startOutboxDispatcher(
  deps: OutboxDispatcherDeps,
  options: OutboxDispatcherOptions,
): RunningDispatcher {
  const { pollIntervalMs, drainTimeoutMs } = options;
  const maxOrgs = options.maxOrgsPerRound ?? 100;
  const batchTimeoutMs = options.batchTimeoutMs ?? 30_000;
  const delays = {
    initialDelayMs: options.initialRetryDelayMs ?? 1_000,
    maxDelayMs: options.maxRetryDelayMs ?? 60_000,
  };
  for (const [name, value] of Object.entries({
    pollIntervalMs,
    drainTimeoutMs,
    maxOrgs,
    batchTimeoutMs,
    ...delays,
  })) {
    checkPositiveInteger(name, value);
  }

  // Stopping ends the waits and the backlog query; draining ends a batch in flight, later.
  const stopping = new AbortController();
  const draining = new AbortController();
  // Functions, not `signal.aborted` inline: stop() changes them while the loop awaits, which
  // narrowing cannot see.
  const isStopping = (): boolean => stopping.signal.aborted;
  const isDraining = (): boolean => draining.signal.aborted;

  const retries = new Map<OrgId, Retry>();
  let backlogFailures = 0;
  // wake() changes this while the loop awaits, so the loop reads it through isWakeRequested.
  const wakes: { requested: boolean; current: AbortController | undefined } = {
    requested: false,
    current: undefined,
  };
  const isWakeRequested = (): boolean => wakes.requested;

  function backOff(orgId: OrgId, details: Record<string, unknown>, error: unknown): void {
    const attempt = (retries.get(orgId)?.attempt ?? 0) + 1;
    const delayMs = retryDelayMs(attempt, deps.random, delays);
    retries.set(orgId, { attempt, retryAtMs: deps.clock.nowEpochMs() + delayMs });
    deps.log.error(
      { org_id: orgId, ...details, attempt, retry_in_ms: delayMs, err: error },
      'outbox delivery failed; retrying the organization later',
    );
  }

  /** Delivers one batch for the organization; resolves with whether more may be waiting. */
  async function deliverOne(orgId: OrgId): Promise<boolean> {
    let outcome: OutboxBatchOutcome;
    try {
      outcome = await deps.deliverBatch(
        orgId,
        AbortSignal.any([draining.signal, AbortSignal.timeout(batchTimeoutMs)]),
      );
    } catch (error) {
      // A batch aborted at the drain deadline rolled back and is delivered again later.
      if (!isDraining()) {
        backOff(orgId, {}, error);
      }
      return false;
    }
    switch (outcome.kind) {
      case 'delivered':
        retries.delete(orgId);
        return outcome.mayHaveMore;
      case 'busy':
        return false;
      case 'failed':
        backOff(
          orgId,
          { event_id: outcome.eventId, seq: outcome.seq, consumer: outcome.consumer },
          outcome.error,
        );
        return false;
      default:
        return assertNever(outcome);
    }
  }

  /** One round; resolves with how long to wait before the next. */
  async function round(): Promise<number> {
    let backlog: readonly OutboxBacklog[];
    try {
      backlog = await deps.backlog({
        maxOrgs,
        signal: AbortSignal.any([stopping.signal, AbortSignal.timeout(batchTimeoutMs)]),
      });
      backlogFailures = 0;
    } catch (error) {
      if (isStopping()) {
        return 0;
      }
      backlogFailures += 1;
      const delayMs = retryDelayMs(backlogFailures, deps.random, delays);
      deps.log.error(
        { err: error, attempt: backlogFailures, retry_in_ms: delayMs },
        'could not read the outbox backlog; retrying later',
      );
      return delayMs;
    }

    // An organization another dispatcher has since delivered starts afresh if it fails again.
    const waiting = new Set(backlog.map((entry) => entry.orgId));
    for (const orgId of retries.keys()) {
      if (!waiting.has(orgId)) {
        retries.delete(orgId);
      }
    }

    let mayHaveMore = false;
    for (const { orgId } of backlog) {
      if (isStopping()) {
        break;
      }
      const retry = retries.get(orgId);
      if (retry === undefined || retry.retryAtMs <= deps.clock.nowEpochMs()) {
        mayHaveMore = (await deliverOne(orgId)) || mayHaveMore;
      }
    }
    return mayHaveMore ? 0 : pollIntervalMs;
  }

  const loop = (async (): Promise<void> => {
    while (!isStopping()) {
      wakes.requested = false;
      const waitMs = await round();
      if (isStopping() || waitMs === 0 || isWakeRequested()) {
        continue;
      }
      const woken = new AbortController();
      wakes.current = woken;
      try {
        await deps.sleep(waitMs, AbortSignal.any([stopping.signal, woken.signal]));
      } catch (error) {
        // Stopping or a wake ends the wait early, and the loop goes on or stops. Any other
        // failure would make the loop spin without waiting, so it stops instead.
        if (!isStopping() && !woken.signal.aborted) {
          deps.log.error({ err: error }, 'the outbox dispatcher stopped: its timer failed');
          return;
        }
      } finally {
        wakes.current = undefined;
      }
    }
  })();

  return {
    wake: () => {
      wakes.requested = true;
      wakes.current?.abort();
    },
    stop: async () => {
      stopping.abort();
      const stopped = new AbortController();
      void deps.sleep(drainTimeoutMs, stopped.signal).then(
        () => {
          deps.log.warn(
            { drain_timeout_ms: drainTimeoutMs },
            'outbox drain deadline passed; aborting the batch in flight, which is delivered again later',
          );
          draining.abort(new Error('The outbox drain deadline passed.'));
        },
        () => undefined,
      );
      try {
        await loop;
      } finally {
        stopped.abort();
      }
    },
  };
}
