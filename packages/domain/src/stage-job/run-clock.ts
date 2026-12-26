// The clocks around a run, from the first to end to the last (ADR 0050): the agent's turn, the
// whole run, the server's take-back of its job, and Temporal's timeout of the attempt. Each leaves
// room for the one before it, so a run that is healthy is only ever ended by its own limits.
import { runLimitRanges, type RunLimits } from '../agent-profile/role-limits.ts';

const minuteMs = 60_000;
const hourMs = 60 * minuteMs;

/**
 * The most time a run may take beside its agent's turn: fetching, starting, pushing, two runs of the
 * tests, each of up to the 24 hours an operator may allow, and three setups of up to an hour (ADR
 * 0054). A runner says how long its own settings allow; one that does not is given all of this.
 */
export const maxBesideTurnMs = 58 * hourMs;

/** The agent's turn: the role's limit, or the stage's timeout if that is shorter. */
export function turnLimitMinutes(limits: RunLimits, stageTimeoutMinutes: number): number {
  return Math.min(limits.timeMinutes, stageTimeoutMinutes);
}

/**
 * When the server takes the job back from a runner that still renews its lease: later than a run
 * within its limits can end. The server does not know the stage's timeout, only the role's limit,
 * which is never shorter than the turn.
 */
export function takeBackAtEpochMs(
  claimedAtEpochMs: number,
  limits: RunLimits,
  besideTurnMs: number | undefined,
): number {
  const beside = Math.min(besideTurnMs ?? maxBesideTurnMs, maxBesideTurnMs);
  return claimedAtEpochMs + limits.timeMinutes * minuteMs + beside;
}

/** How long a stage may wait for runners in all, over every attempt at it. */
export const stageWaitMs = 7 * 24 * hourMs;

/** When one job of a stage was queued, leased and ended, by the app's clock. */
export interface JobTimes {
  readonly isQueued: boolean;
  readonly queuedAtEpochMs: number;
  /** Its last lease's; null if no runner claimed it. */
  readonly leasedAtEpochMs: number | null;
  /** Null unless a runner holds it. */
  readonly leaseExpiresAtEpochMs: number | null;
  readonly endedAtEpochMs: number | null;
}

/**
 * How long a job has been without a runner, and whether it is now: while it is queued, and once its
 * runner's lease has run out. A job a runner gave back counts from when it was first queued.
 */
export function jobWaitMs(
  job: JobTimes,
  nowEpochMs: number,
): { readonly waitedMs: number; readonly isWaiting: boolean } {
  if (job.isQueued) {
    return { waitedMs: Math.max(0, nowEpochMs - job.queuedAtEpochMs), isWaiting: true };
  }
  const claimedAt = job.leasedAtEpochMs ?? job.endedAtEpochMs ?? job.queuedAtEpochMs;
  const overdueMs =
    job.leaseExpiresAtEpochMs === null ? 0 : Math.max(0, nowEpochMs - job.leaseExpiresAtEpochMs);
  return {
    waitedMs: Math.max(0, claimedAt - job.queuedAtEpochMs) + overdueMs,
    isWaiting: job.leaseExpiresAtEpochMs !== null && nowEpochMs >= job.leaseExpiresAtEpochMs,
  };
}

/** How long the answer of a job that ended may take to reach the pipeline. */
const deliveryMs = hourMs;

/**
 * The timeout of an attempt in Temporal, the last of the clocks: the whole wait, then the longest
 * run any settings allow. It ends only what every other clock missed.
 */
export function attemptTimeoutMs(waitMs: number): number {
  return waitMs + runLimitRanges.timeMinutes.max * minuteMs + maxBesideTurnMs + deliveryMs;
}
