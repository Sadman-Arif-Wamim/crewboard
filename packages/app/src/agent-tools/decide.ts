import {
  decideToolCall,
  toolCallDecided,
  type AgentTool,
  type LeasedStageJob,
  type RunCapability,
  type StageJob,
  type ToolCallRefusal,
} from '@crewboard/domain';
import type { CancellationSignal, Clock, Result, TicketId } from '@crewboard/kernel';
import type { ToolCallLog } from './ports.ts';

/** A call of one of the board's tools, by the run whose capability it is. */
export interface AgentCall {
  readonly capability: RunCapability;
  readonly traceId: string;
}

/**
 * Asks the policy about a call and records its decision, whichever it is. Nothing is done for the
 * agent before this answers, so a decision that cannot be recorded fails the call.
 */
export async function decideAndRecord(
  deps: { readonly clock: Clock; readonly log: ToolCallLog },
  call: AgentCall & {
    readonly tool: AgentTool;
    /** The ticket the call reaches for; the run's own if it names none. */
    readonly ticketId: TicketId | undefined;
  },
  job: StageJob | undefined,
  signal: CancellationSignal,
): Promise<Result<LeasedStageJob, ToolCallRefusal>> {
  const { capability, tool } = call;
  const decided = decideToolCall(
    capability,
    {
      tool,
      resource: {
        orgId: capability.orgId,
        projectId: capability.projectId,
        subject:
          call.ticketId === undefined
            ? capability.subject
            : { kind: 'ticket', ticketId: call.ticketId },
      },
    },
    job,
    deps.clock,
  );
  await deps.log.record(
    toolCallDecided(capability, tool, decided, deps.clock),
    call.traceId,
    signal,
  );
  return decided;
}
