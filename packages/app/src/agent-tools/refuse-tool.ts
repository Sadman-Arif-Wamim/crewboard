// A call of a tool the run's contract does not give it (ADR 0044). The tool is not listed to the
// run, but an agent may name it anyway, and that is worth knowing: the refusal is recorded.
import type { AgentTool, ToolCallRefusal } from '@crewboard/domain';
import { err, type CancellationSignal, type Clock, type Result } from '@crewboard/kernel';
import type { StageJobReader } from '../stage-jobs/ports.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import { decideAndRecord, type AgentCall } from './decide.ts';
import type { ToolCallLog } from './ports.ts';

/** Asks the policy about a tool the capability does not carry, and records that it refused. */
export function refuseAgentTool(
  deps: {
    readonly clock: Clock;
    readonly jobs: StageJobReader;
    readonly log: ToolCallLog;
    readonly tracer: Tracer;
  },
  call: AgentCall & { readonly tool: AgentTool },
  signal: CancellationSignal,
): Promise<Result<never, ToolCallRefusal>> {
  return inUseCaseSpan(deps.tracer, 'refuseAgentTool', async () => {
    const { capability, tool } = call;
    if (capability.tools.includes(tool)) {
      throw new Error('A tool the run may call was sent to be refused.');
    }
    const job = await deps.jobs.findJob(capability.orgId, capability.jobId, signal);
    const decided = await decideAndRecord(deps, { ...call, ticketId: undefined }, job, signal);
    if (decided.ok) {
      throw new Error('The policy allowed a tool the capability does not carry.');
    }
    return err(decided.error);
  });
}
