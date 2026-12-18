// The record of each decision on an agent's tool call (ADR 0011): who called which tool, whether
// it was allowed and why not. IDs and codes only, never what the agent sent.
import {
  assertNever,
  type Clock,
  type OrgId,
  type ProjectId,
  type Result,
  type RunId,
  type StageJobId,
} from '@crewboard/kernel';
import type { FencingToken } from '../lease/lease.ts';
import type { StageJobSubject } from '../stage-job/stage-job.ts';
import type { AgentTool, RunCapability } from './capability.ts';
import type { ToolCallRefusal } from './policy.ts';

export const toolCallDecisions = ['allowed', 'refused'] as const;

export const toolCallRefusalReasons = [
  'capability_expired',
  'tool_not_allowed',
  'wrong_ticket',
  'stale_capability',
  'lease_expired',
] as const;
export type ToolCallRefusalReason = (typeof toolCallRefusalReasons)[number];

/** The IDs every event of an agent's run carries, with the fencing token it presented. */
export interface AgentEventPayload {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  /** The run's ticket, or its brief for a planner's run. */
  readonly subject: StageJobSubject;
  readonly runId: RunId;
  readonly jobId: StageJobId;
  readonly fencingToken: FencingToken;
}

/** Recorded for every tool call the policy decided. The ticket or brief is the run's own. */
export interface ToolCallDecided {
  readonly type: 'ToolCallDecided';
  readonly version: 2;
  readonly occurredAtEpochMs: number;
  readonly payload: AgentEventPayload & { readonly tool: AgentTool } & (
      | { readonly decision: 'allowed'; readonly reason: null }
      | { readonly decision: 'refused'; readonly reason: ToolCallRefusalReason }
    );
}

function reasonOf(refusal: ToolCallRefusal): ToolCallRefusalReason {
  switch (refusal.code) {
    case 'CapabilityExpired':
      return 'capability_expired';
    case 'ToolNotAllowed':
      return 'tool_not_allowed';
    case 'WrongTicket':
      return 'wrong_ticket';
    case 'StaleCapability':
      return 'stale_capability';
    case 'LeaseExpired':
      return 'lease_expired';
    default:
      return assertNever(refusal);
  }
}

/** The event that records what the policy decided about one call. */
export function toolCallDecided(
  capability: RunCapability,
  tool: AgentTool,
  decided: Result<unknown, ToolCallRefusal>,
  clock: Clock,
): ToolCallDecided {
  return {
    type: 'ToolCallDecided',
    version: 2,
    occurredAtEpochMs: clock.nowEpochMs(),
    payload: {
      orgId: capability.orgId,
      projectId: capability.projectId,
      subject: capability.subject,
      runId: capability.runId,
      jobId: capability.jobId,
      fencingToken: capability.fencingToken,
      tool,
      ...(decided.ok
        ? { decision: 'allowed', reason: null }
        : { decision: 'refused', reason: reasonOf(decided.error) }),
    },
  };
}
