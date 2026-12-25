// What the ticket pipeline's workflow knows of its stages and their outcomes. Temporal keeps all of
// it in the workflow's history, so it is small, plain JSON, and holds no text an agent wrote.
import type { StageVerdict } from '@crewboard/app';
import { stageWaitMs, type CommitId } from '@crewboard/domain';
import { assertNever, type StageJobId } from '@crewboard/kernel';
import {
  stageRole,
  type PipelineSpec,
  type RetryPolicy,
  type Stage,
} from '@crewboard/pipeline-spec';

export interface PlannedAgentStage {
  readonly name: string;
  readonly role: 'build' | 'qa';
  /**
   * One attempt's. The runner holds the agent's turn to it; only a workflow from before `waitMs`
   * counts the wait for a runner in it.
   */
  readonly timeoutMs: number;
  /**
   * How long the stage may wait for runners, over all its attempts (ADR 0050). Absent from the
   * pipelines of workflows started before it.
   */
  readonly waitMs?: number;
  readonly retry: RetryPolicy;
}

export interface PlannedHumanStage {
  readonly name: string;
  readonly role: 'human';
  /** The deadline for a person's decision. */
  readonly timeoutMs: number;
}

export interface PlannedMergeStage {
  readonly name: string;
  readonly role: 'merge';
  /** One attempt's, the wait for other merges into the repository included. */
  readonly timeoutMs: number;
  readonly retry: RetryPolicy;
}

export type PlannedStage = PlannedAgentStage | PlannedHumanStage | PlannedMergeStage;

/** The role of the agent stage a job was queued for, by its name. */
export function agentStageRole(name: string): 'build' | 'qa' {
  return stageRole({ kind: 'agent', name: name as Stage['name'] }) === 'qa' ? 'qa' : 'build';
}

function planned(stage: Stage): PlannedStage {
  const { name } = stage;
  const timeoutMs = stage.timeoutMinutes * 60_000;
  switch (stage.kind) {
    case 'agent':
      return {
        ...{ name, role: agentStageRole(name), timeoutMs, retry: stage.retry },
        waitMs: stageWaitMs,
      };
    case 'human':
      return { name, role: 'human', timeoutMs };
    case 'merge':
      return { name, role: 'merge', timeoutMs, retry: stage.retry };
    default:
      return assertNever(stage);
  }
}

/** The pipeline as its workflow runs it. */
export function plannedStages(pipeline: PipelineSpec): readonly PlannedStage[] {
  return pipeline.stages.map(planned);
}

/** How an agent stage ended, when it did not fail. */
export type StageReport =
  | { readonly kind: 'passed'; readonly commit: CommitId | null }
  /** QA sent the work back; `jobId` is the job whose result says why. */
  | { readonly kind: 'returned'; readonly jobId: StageJobId };

/** The type of the failure that ends an attempt at a stage; its message is the reason's code. */
export const stageFailedType = 'StageFailed';

export function stageReport(
  jobId: StageJobId,
  verdict: Exclude<StageVerdict, { readonly kind: 'failed' }>,
): StageReport {
  return verdict.kind === 'passed' ? verdict : { kind: 'returned', jobId };
}
