// How long a stage has waited for runners, over every attempt at it (ADR 0050). A run's own limits
// never count this time, so the wait has an end of its own.
import type { EngineName } from '@crewboard/domain';
import type { Clock, RunId } from '@crewboard/kernel';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { PipelineStore } from './ports.ts';

export interface StageWait {
  /** The time its jobs spent without a runner, added up. */
  readonly waitedMs: number;
  /**
   * Null while a runner works on the stage. Otherwise the engines it waits for, when no paired
   * runner has any of them (ADR 0043).
   */
  readonly waitingFor: { readonly engines: readonly EngineName[] | null } | null;
}

export function readStageWait(
  deps: {
    readonly store: Pick<PipelineStore, 'stageWait'>;
    readonly clock: Clock;
    readonly tracer: Tracer;
  },
  input: { readonly runId: RunId; readonly stage: string },
): Promise<StageWait> {
  return inUseCaseSpan(deps.tracer, 'readStageWait', () =>
    deps.store.stageWait(input.runId, input.stage, deps.clock.nowEpochMs()),
  );
}
