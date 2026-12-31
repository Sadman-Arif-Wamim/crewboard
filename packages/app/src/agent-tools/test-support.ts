// What agents' tool calls store, in memory, for tests of this package and of the server.
import {
  capabilityFor,
  defaultRunnerEngines,
  parseCapabilityLifetime,
  parseCommitId,
  parseFencingToken,
  parseLeaseDuration,
  type AgentRole,
  type Artifact,
  type ArtifactAttached,
  type LeasedStageJob,
  type ReviewRequest,
  type ReviewRequested,
  type RunCapability,
  type ToolCallDecided,
} from '@crewboard/domain';
import {
  BriefId,
  OrgId,
  RunId,
  RunnerId,
  StageJobId,
  UserId,
  type Clock,
  type IdGenerator,
  type Result,
} from '@crewboard/kernel';
import { createProject } from '../projects/create-project.ts';
import { claimNextJob } from '../stage-jobs/stage-jobs.ts';
import {
  createInMemoryProjectStore,
  createInMemoryStageJobs,
  createInMemorySummaries,
  createInMemoryTicketReader,
  createInMemoryTickets,
  createRecordingTracer,
  type InMemoryTickets,
} from '../testing.ts';
import { addBlocker } from '../tickets/blockers.ts';
import { createTicket } from '../tickets/create-ticket.ts';
import type {
  AgentArtifactStore,
  AgentReviewStore,
  DependencyReader,
  ToolCallLog,
} from './ports.ts';

export interface InMemoryAgentTools {
  readonly log: ToolCallLog;
  readonly artifacts: AgentArtifactStore;
  readonly reviews: AgentReviewStore;
  /** The events recorded, in order, each with its trace ID. */
  readonly events: readonly {
    readonly event: ToolCallDecided | ArtifactAttached | ReviewRequested;
    readonly traceId: string;
  }[];
  readonly storedArtifacts: readonly Artifact[];
  readonly storedReviews: readonly ReviewRequest[];
}

export function createInMemoryAgentTools(): InMemoryAgentTools {
  const events: InMemoryAgentTools['events'][number][] = [];
  const artifacts: { readonly jobId: string; readonly artifact: Artifact }[] = [];
  const reviews = new Map<string, ReviewRequest>();
  const leaseOf = (job: LeasedStageJob) => `${job.id}/${String(job.lease.fencingToken)}`;
  return {
    events,
    get storedArtifacts() {
      return artifacts.map(({ artifact }) => artifact);
    },
    get storedReviews() {
      return [...reviews.values()];
    },
    log: {
      record: (event, traceId) => {
        events.push({ event, traceId });
        return Promise.resolve();
      },
    },
    artifacts: {
      countOf: (job) => Promise.resolve(artifacts.filter(({ jobId }) => jobId === job.id).length),
      add: (job, artifact, event, traceId) => {
        artifacts.push({ jobId: job.id, artifact });
        events.push({ event, traceId });
        return Promise.resolve();
      },
    },
    reviews: {
      isRequested: (job) => Promise.resolve(reviews.has(leaseOf(job))),
      add: (job, request, event, traceId) => {
        reviews.set(leaseOf(job), request);
        events.push({ event, traceId });
        return Promise.resolve();
      },
    },
  };
}

/** Reads what each of `tickets` waits for, as the Postgres reader does. */
export function createInMemoryDependencyReader(tickets: InMemoryTickets): DependencyReader {
  return {
    dependenciesOf: (_orgId, projectId, ticketId) => {
      const waitsFor = tickets.blockers.get(ticketId) ?? new Set();
      return Promise.resolve(
        tickets.tickets
          .filter((ticket) => ticket.projectId === projectId && waitsFor.has(ticket.id))
          .toSorted((left, right) => (left.id < right.id ? -1 : 1))
          .map(({ id, key, title, lane, status }) => ({ id, key, title, lane, status })),
      );
    },
  };
}

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a valid example: ${JSON.stringify(result.error)}`);
  }
  return result.value;
}

/**
 * A run whose job a runner holds for 30 seconds, its capability, its ticket "Add a greeting", and
 * a second ticket "Set up the project" that the first one waits for. A planner's job is a brief's.
 */
export async function anAgentRun(deps: {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly role?: AgentRole;
}) {
  const { clock, ids, role: jobRole = 'builder' } = deps;
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const tracer = createRecordingTracer();
  const projects = createInMemoryProjectStore();
  const tickets = createInMemoryTickets(projects);
  const jobs = createInMemoryStageJobs();
  const tools = createInMemoryAgentTools();
  const orgId = OrgId.generate(ids);
  const createdBy = UserId.generate(ids);
  const { project } = parsed(
    await createProject(
      { clock, ids, store: projects, tracer },
      { orgId, createdBy, name: 'Example', key: 'EXAMPLE', seed: undefined, traceId },
    ),
  );
  const aTicket = async (title: string, description: string, criteria: readonly string[]) =>
    parsed(
      await createTicket(
        { clock, ids, store: tickets.storeIn(orgId), tracer },
        {
          ...{ projectId: project.id, createdBy, title, description, lane: 'backend', traceId },
          acceptanceCriteria: criteria,
        },
      ),
    ).ticket;
  const criteria = ['The greeting holds the name.'];
  const draft = await aTicket('Add a greeting', 'Greet people by name.', criteria);
  const blocker = await aTicket('Set up the project', '', []);
  const { ticket } = parsed(
    await addBlocker(
      { clock, store: tickets.blockerStoreIn(orgId), tracer },
      {
        projectId: project.id,
        ticketId: draft.id,
        blockerId: blocker.id,
        changedBy: createdBy,
        traceId,
      },
    ),
  );
  const jobId = StageJobId.generate(ids);
  jobs.add({
    id: jobId,
    orgId,
    projectId: project.id,
    subject:
      jobRole === 'planner'
        ? { kind: 'brief', briefId: BriefId.generate(ids) }
        : { kind: 'ticket', ticketId: ticket.id },
    runId: RunId.generate(ids),
    stage: { planner: 'plan', builder: 'build', qa: 'qa' }[jobRole],
    role: jobRole,
    attempt: 1,
    baseCommit: parsed(parseCommitId('c0ffee'.padEnd(40, '0'))),
    baseRunId: null,
    queuedAtEpochMs: clock.nowEpochMs(),
    status: 'queued',
    lease: { status: 'available', fencingToken: parsed(parseFencingToken(0)) },
  });
  /** Puts the job back in the queue with its token, as its runner does when it shuts down. */
  const handBack = (): void => {
    const held = jobs.job(jobId);
    if (held === undefined) {
      throw new Error('Expected the job.');
    }
    const { id, projectId, subject, runId, stage, role, attempt, baseCommit, baseRunId } = held;
    jobs.add({
      ...{ id, orgId, projectId, subject, runId, stage, role, attempt, baseCommit, baseRunId },
      queuedAtEpochMs: held.queuedAtEpochMs,
      status: 'queued',
      lease: { status: 'available', fencingToken: held.lease.fencingToken },
    });
  };
  const claimNext = () =>
    claimNextJob(
      {
        clock,
        ids,
        tracer,
        store: jobs.storeFor(orgId),
        leaseDurationMs: parsed(parseLeaseDuration(30_000)),
      },
      { runnerId: RunnerId.generate(ids), engines: defaultRunnerEngines, traceId },
    );
  /** Another runner's claim finds the job's lease run out and abandons the job. */
  const abandon = async (): Promise<void> => {
    await claimNext();
    if (jobs.job(jobId)?.status !== 'abandoned') {
      throw new Error('Expected the job to be overdue.');
    }
  };
  /** A runner claims the queued job; answers the job and its run's capability. */
  const claim = async (): Promise<{
    readonly job: LeasedStageJob;
    readonly capability: RunCapability;
  }> => {
    const claimed = await claimNext();
    if (claimed.kind === 'none') {
      throw new Error('Expected a job to claim.');
    }
    const capability = capabilityFor(claimed.job, clock, {
      lifetimeMs: parsed(parseCapabilityLifetime(600_000)),
    });
    return { job: claimed.job, capability };
  };
  return {
    ...(await claim()),
    claim,
    handBack,
    abandon,
    traceId,
    ticket,
    blocker,
    jobs,
    tools,
    summaries: createInMemorySummaries(projects),
    tickets: createInMemoryTicketReader(projects, tickets),
    dependencies: createInMemoryDependencyReader(tickets),
  };
}
