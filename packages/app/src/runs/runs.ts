// What members read about runs (ADR 0038): a run's jobs, and each job's progress as its runner
// reported it. Agents write the progress, so everything in it is untrusted text.
import type { StageJobNotFound } from '@crewboard/domain';
import type { CancellationSignal, OrgId, Result, RunId, StageJobId } from '@crewboard/kernel';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { ProgressPage, RunNotFound, RunReader, RunSnapshot } from './ports.ts';

/** The most progress entries one read returns. */
export const maxProgressPageSize = 200;

export interface RunReadDeps {
  readonly reader: RunReader;
  readonly tracer: Tracer;
}

/** A run and its jobs, for a member of its organization. */
export function readRun(
  deps: RunReadDeps,
  input: { readonly orgId: OrgId; readonly runId: RunId },
  signal: CancellationSignal,
): Promise<Result<RunSnapshot, RunNotFound>> {
  return inUseCaseSpan(deps.tracer, 'readRun', () =>
    deps.reader.read(input.orgId, input.runId, signal),
  );
}

/** The progress of one of a run's jobs after `afterSeq`, for a member of its organization. */
export function readRunProgress(
  deps: RunReadDeps,
  input: {
    readonly orgId: OrgId;
    readonly runId: RunId;
    readonly jobId: StageJobId;
    readonly afterSeq: number;
    readonly limit: number;
  },
  signal: CancellationSignal,
): Promise<Result<ProgressPage, RunNotFound | StageJobNotFound>> {
  return inUseCaseSpan(deps.tracer, 'readRunProgress', () => {
    // Routes parse both first, so one out of range here is a bug, not a business outcome.
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > maxProgressPageSize) {
      throw new RangeError(
        `Expected a page size from 1 to ${String(maxProgressPageSize)}, got ${String(input.limit)}.`,
      );
    }
    if (!Number.isSafeInteger(input.afterSeq) || input.afterSeq < 0) {
      throw new RangeError(`Expected a seq of 0 or more, got ${String(input.afterSeq)}.`);
    }
    return deps.reader.readProgress(
      input.orgId,
      input.runId,
      input.jobId,
      { afterSeq: input.afterSeq, limit: input.limit },
      signal,
    );
  });
}
