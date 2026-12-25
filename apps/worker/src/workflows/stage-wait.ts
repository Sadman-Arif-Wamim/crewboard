// The end of a stage's wait for runners (ADR 0050), for the workflows that run agents. A stage may
// wait only so long in all, over every attempt at it, and that time is no part of a run's own
// limits. A timer runs beside the attempts and asks, when it fires, how long the stage has really
// waited: a job that a runner took and gave back, or an attempt that ran and failed, moves the end.
import type { StageWait } from '@crewboard/app';
import { CancellationScope, sleep } from '@temporalio/workflow';

/** Workflows started before it keep the stage's timeout for the wait too (ADR 0033). */
export const separateWaitPatch = 'separate-wait';

/** How soon to look again when the whole wait is used up but a runner is at work. */
const recheckMs = 60 * 60_000;
/** Between two looks at least, so clocks that disagree a little cannot make a busy loop. */
const minCheckMs = 1_000;

export type Waited<T> =
  | { readonly kind: 'ended'; readonly value: T }
  /** No runner took it in time; `engines` as in `StageWait`. */
  | { readonly kind: 'waited-out'; readonly engines: readonly string[] | null };

async function untilWaitedOut(
  waitMs: number,
  readWait: () => Promise<StageWait>,
): Promise<Waited<never>> {
  for (let nextMs = waitMs; ;) {
    await sleep(nextMs);
    const { waitedMs, waitingFor } = await readWait();
    const leftMs = waitMs - waitedMs;
    if (leftMs <= 0 && waitingFor !== null) {
      return { kind: 'waited-out', engines: waitingFor.engines };
    }
    nextMs = leftMs <= 0 ? recheckMs : Math.max(minCheckMs, leftMs);
  }
}

/** Runs the attempts at a stage until they end, or until they have waited `waitMs` for runners. */
export async function withinWait<T>(
  waitMs: number,
  readWait: () => Promise<StageWait>,
  attempts: () => Promise<T>,
): Promise<Waited<T>> {
  const scope = new CancellationScope();
  try {
    return await scope.run(() =>
      Promise.race([
        attempts().then((value) => ({ kind: 'ended' as const, value })),
        untilWaitedOut(waitMs, readWait),
      ]),
    );
  } finally {
    // Ends whichever is left: the timer, or the attempt no runner took.
    scope.cancel();
  }
}

const dayMs = 24 * 60 * 60_000;

/** How a wait is told to people, such as "7 days". */
function waitWords(waitMs: number): string {
  const days = Math.round(waitMs / dayMs);
  return days < 1 ? 'the time it may wait' : days === 1 ? '1 day' : `${String(days)} days`;
}

/** Why a stage that no runner took ended, for people. */
export function waitedOutWords(
  stage: string,
  waitMs: number,
  engines: readonly string[] | null,
): string {
  const needs = engines === null ? '' : ` It needs a runner with: ${engines.join(' or ')}.`;
  return `No runner took the ${stage} stage’s work within ${waitWords(waitMs)}.${needs}`;
}
