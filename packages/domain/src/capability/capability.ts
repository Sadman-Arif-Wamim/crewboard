import {
  err,
  ok,
  type Brand,
  type Clock,
  type OrgId,
  type ProjectId,
  type Result,
  type RunId,
  type StageJobId,
} from '@crewboard/kernel';
import type { FencingToken } from '../lease/lease.ts';
import type { LeasedStageJob, StageJobSubject } from '../stage-job/stage-job.ts';
import type { InvalidCapabilityLifetime } from './errors.ts';

/** The board's tools an agent working on a ticket is given (ADR 0005). */
export const ticketTools = [
  'get_ticket',
  'list_dependencies',
  'post_progress',
  'attach_artifact',
  'request_review',
  'ask_human',
] as const;

/** The board's tools a planner working on a brief is given: only proposing its plan (ADR 0037). */
export const plannerTools = ['propose_plan'] as const;

/** Every tool of the board an agent can be given (ADR 0005). */
export const agentTools = [...ticketTools, ...plannerTools] as const;
export type AgentTool = (typeof agentTools)[number];

/** The tools a run's capability carries: a ticket's tools, or a planner's, never both. */
export function toolsFor(subject: StageJobSubject): readonly AgentTool[] {
  return subject.kind === 'ticket' ? ticketTools : plannerTools;
}

/**
 * What one run's agent may do (ADR 0011): these tools, on this ticket or brief, until it expires
 * or the job's lease moves on. It names the job because each job has fencing tokens of its own.
 */
export interface RunCapability {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly subject: StageJobSubject;
  readonly runId: RunId;
  readonly jobId: StageJobId;
  readonly fencingToken: FencingToken;
  readonly tools: readonly AgentTool[];
  /** In whole seconds, the precision a token carries. */
  readonly expiresAtEpochMs: number;
}

/** How long a capability lasts at most; its lease usually ends it sooner. */
export type CapabilityLifetimeMs = Brand<number, 'CapabilityLifetimeMs'>;
export const minCapabilityLifetimeMs = 60_000;
export const maxCapabilityLifetimeMs = 86_400_000;

/** Parses a capability's lifetime, such as one read from configuration. */
export function parseCapabilityLifetime(
  input: unknown,
): Result<CapabilityLifetimeMs, InvalidCapabilityLifetime> {
  if (
    typeof input === 'number' &&
    Number.isInteger(input) &&
    input >= minCapabilityLifetimeMs &&
    input <= maxCapabilityLifetimeMs
  ) {
    // Safe: checked just above.
    return ok(input as CapabilityLifetimeMs);
  }
  return err({
    code: 'InvalidCapabilityLifetime',
    message: `A capability lasts a whole number of milliseconds from ${String(minCapabilityLifetimeMs)} to ${String(maxCapabilityLifetimeMs)}.`,
  });
}

/**
 * The capability of the run that holds the job's lease, lasting at most `lifetimeMs` from now,
 * with the tools of its kind of job.
 */
export function capabilityFor(
  job: LeasedStageJob,
  clock: Clock,
  input: { readonly lifetimeMs: CapabilityLifetimeMs },
): RunCapability {
  const endsAtEpochMs = clock.nowEpochMs() + input.lifetimeMs;
  return {
    orgId: job.orgId,
    projectId: job.projectId,
    subject: job.subject,
    runId: job.runId,
    jobId: job.id,
    fencingToken: job.lease.fencingToken,
    tools: toolsFor(job.subject),
    expiresAtEpochMs: endsAtEpochMs - (endsAtEpochMs % 1_000),
  };
}
