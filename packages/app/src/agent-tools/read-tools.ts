// The board's tools that only read (P1-29). Each asks the policy on the job as it is now.
import {
  ticketIdOf,
  type AgentTool,
  type CommitId,
  type LeasedStageJob,
  type ToolCallRefusal,
} from '@crewboard/domain';
import {
  ok,
  type CancellationSignal,
  type Clock,
  type Result,
  type TicketId,
} from '@crewboard/kernel';
import type { ProjectNotFound } from '../projects/repository-ports.ts';
import type { MadeSummary, ProjectSummaryReader } from '../projects/summary-ports.ts';
import type { StageJobReader } from '../stage-jobs/ports.ts';
import type { FoundTicket, TicketNotFound, TicketReader } from '../tickets/ports.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import { decideAndRecord, type AgentCall } from './decide.ts';
import type { DependencyReader, TicketDependency, ToolCallLog } from './ports.ts';

export interface AgentReadDeps {
  readonly clock: Clock;
  readonly jobs: StageJobReader;
  /** Commits each decision by itself, before anything is read for the agent. */
  readonly log: ToolCallLog;
  readonly tickets: TicketReader;
  readonly dependencies: DependencyReader;
  readonly tracer: Tracer;
}

export type AgentReadFailure = ToolCallRefusal | ProjectNotFound | TicketNotFound;

/** A read, of the run's own ticket unless it names one. */
type AgentRead = AgentCall & { readonly ticketId: TicketId | undefined };

async function authorized(
  deps: Pick<AgentReadDeps, 'clock' | 'jobs' | 'log'>,
  tool: AgentTool,
  read: AgentRead,
  signal: CancellationSignal,
): Promise<Result<LeasedStageJob, ToolCallRefusal>> {
  const { orgId, jobId } = read.capability;
  const job = await deps.jobs.findJob(orgId, jobId, signal);
  return decideAndRecord(deps, { ...read, tool }, job, signal);
}

/** The run's ticket, for its agent. */
export function readAgentTicket(
  deps: AgentReadDeps,
  read: AgentRead,
  signal: CancellationSignal,
): Promise<Result<FoundTicket, AgentReadFailure>> {
  return inUseCaseSpan(deps.tracer, 'readAgentTicket', async () => {
    const job = await authorized(deps, 'get_ticket', read, signal);
    // Only a ticket's capability carries this tool, so the job is a ticket's.
    return job.ok
      ? deps.tickets.get(job.value.orgId, job.value.projectId, ticketIdOf(job.value), signal)
      : job;
  });
}

/** The tickets the run's ticket waits for, for its agent. */
export function listAgentDependencies(
  deps: AgentReadDeps,
  read: AgentRead,
  signal: CancellationSignal,
): Promise<Result<readonly TicketDependency[], ToolCallRefusal>> {
  return inUseCaseSpan(deps.tracer, 'listAgentDependencies', async () => {
    const job = await authorized(deps, 'list_dependencies', read, signal);
    if (!job.ok) {
      return job;
    }
    const { orgId, projectId } = job.value;
    return ok(
      await deps.dependencies.dependenciesOf(orgId, projectId, ticketIdOf(job.value), signal),
    );
  });
}

export type AgentSummaryDeps = Pick<AgentReadDeps, 'clock' | 'jobs' | 'log' | 'tracer'> & {
  readonly summaries: ProjectSummaryReader;
};

export interface AgentSummary {
  /** Undefined while the project has none. */
  readonly made: MadeSummary | undefined;
  /** The commit the run starts from, which may be another one than the summary's. */
  readonly runBaseCommit: CommitId;
}

/** The summary of the run's own project, for its agent. There is no other project to ask for. */
export function readAgentProjectSummary(
  deps: AgentSummaryDeps,
  call: AgentCall,
  signal: CancellationSignal,
): Promise<Result<AgentSummary, ToolCallRefusal | ProjectNotFound>> {
  return inUseCaseSpan(deps.tracer, 'readAgentProjectSummary', async () => {
    const read = { ...call, ticketId: undefined };
    const job = await authorized(deps, 'get_project_summary', read, signal);
    if (!job.ok) {
      return job;
    }
    const { orgId, projectId, baseCommit } = job.value;
    const found = await deps.summaries.summaryOf(orgId, projectId, signal);
    return found.ok ? ok({ made: found.value, runBaseCommit: baseCommit }) : found;
  });
}
