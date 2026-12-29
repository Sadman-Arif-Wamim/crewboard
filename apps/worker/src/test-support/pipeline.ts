// A ticket pipeline without Postgres or runners, for tests of its workflow: the real activities and
// use cases over the in-memory store, with each stage job ended as its test scripts it, and each
// review decided as it scripts it. Temporal, the task tokens, the signals and the retries are real.
import { randomUUID } from 'node:crypto';
import {
  stageVerdict,
  blockTicket,
  decideTicketReview,
  openTicketReview,
  readStageWait,
  enterStage,
  finishTicket,
  giveUpMerge,
  mergeTicket,
  type MainBranch,
  type MergeDeps,
  type MergeStore,
  type PipelineDeps,
  type StageJobAttachments,
} from '@crewboard/app';
import {
  simulatedEngine,
  claimStageJob,
  completeStageJob,
  createTicket,
  markReady,
  parseCommitId,
  parseLeaseDuration,
  parseProjectKey,
  parseReviewComment,
  ticketKey,
  type CommitId,
  type Review,
  type StageJob,
  type StageJobResult,
  type Ticket,
} from '@crewboard/domain';
import {
  OrgId,
  ProjectId,
  RunnerId,
  UserId,
  type Result,
  type ReviewId,
  type StageJobId,
  type TicketId,
} from '@crewboard/kernel';
import { ApplicationFailure, type Client } from '@temporalio/client';
import {
  createPipelineActivities,
  startAttempt,
  type AgentStageRequest,
  type PipelineActivityDeps,
} from '../activities/pipeline-activities.ts';
import {
  agentStageRole,
  stageFailedType,
  stageReport,
  type PlannedStage,
} from '../pipelines/planned-stages.ts';
import { reviewDecidedSignal } from '../workflows/ticket-pipeline.ts';

/** A valid W3C trace ID, as the event store requires: every event names one. */
const exampleTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';

/** The value of a result a test knows to be one. */
export function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a value, got ${JSON.stringify(result.error)}.`);
  }
  return result.value;
}

/** A commit ID made from `n`. */
export function commitOf(n: number): CommitId {
  return parsed(parseCommitId(n.toString(16).padStart(40, '0')));
}

const retry = {
  maxAttempts: 3,
  initialIntervalSeconds: 10,
  backoffCoefficient: 2,
  maxIntervalSeconds: 300,
};
/** The default pipeline's stages. */
export const buildStage = { name: 'build', role: 'build', timeoutMs: 3_600_000, retry } as const;
export const qaStage = { name: 'qa', role: 'qa', timeoutMs: 3_600_000, retry } as const;
export const reviewStage = { name: 'review', role: 'human', timeoutMs: 604_800_000 } as const;
export const mergeStage = { name: 'merge', role: 'merge', timeoutMs: 600_000, retry } as const;

export function built(commit: CommitId): StageJobResult {
  return {
    outcome: 'succeeded',
    change: { commit, diff: { filesChanged: 1, insertions: 1, deletions: 0 } },
    test: { status: 'not_configured' },
  };
}
export const checked: StageJobResult = {
  outcome: 'succeeded',
  change: null,
  test: { status: 'passed', durationMs: 5, outputTail: 'ok\n' },
};
export const testsFailed: StageJobResult = {
  outcome: 'failed',
  reason: 'tests_failed',
  message: 'The test command exited with code 1.',
  change: null,
  test: { status: 'failed', exitCode: 1, durationMs: 5, outputTail: 'not ok 1\n' },
};
export function failedFor(reason: 'agent_failed' | 'invalid_job'): StageJobResult {
  return { outcome: 'failed', reason, message: 'Example failure.', change: null, test: null };
}

/**
 * What the use cases run on: the in-memory pipelines of `@crewboard/app/testing` with a clock, IDs
 * and a tracer, which only test files may import, so each test file makes its own.
 */
export interface TestBoard extends PipelineDeps {
  readonly mergeStore: MergeStore;
  readonly tickets: Map<TicketId, Ticket>;
  readonly jobs: Map<StageJobId, StageJob>;
  readonly attachments: ReadonlyMap<StageJobId, StageJobAttachments>;
  readonly reviews: ReadonlyMap<ReviewId, Review>;
  readonly events: readonly string[];
}

/**
 * A person's decision, taken when a review of `commit` opens: recorded, then signalled as the
 * outbox would. A `reviewerId` that is no person's is signalled without being recorded.
 */
export interface ScriptedDecision {
  readonly commit: CommitId;
  readonly decision: 'approved' | 'changes_requested';
  readonly reviewerId?: string;
  readonly comment?: string;
}

export const approveOn = (commit: CommitId): ScriptedDecision => ({ commit, decision: 'approved' });
export const requestChangesOn = (
  commit: CommitId,
  comment = 'Example change.',
): ScriptedDecision => ({
  commit,
  decision: 'changes_requested',
  comment,
});

/** A ready ticket and the activities its pipeline calls; `results` end its jobs, in order. */
export function aPipelineTicket(options: {
  readonly client: Client;
  readonly board: TestBoard;
  readonly stages: readonly PlannedStage[];
  /** One for each job, in the order they are queued; `silent` leaves the job open. */
  readonly results: readonly (StageJobResult | 'silent')[];
  readonly readPipeline?: PipelineActivityDeps['readPipeline'];
  /** The project's main, for a pipeline with a merge stage. */
  readonly main?: MainBranch;
  /** Taken in order, each by the first review that opens on its commit. */
  readonly decisions?: readonly ScriptedDecision[];
}) {
  const { client, stages, board: pipelines } = options;
  const { clock, ids, store, tracer } = pipelines;
  const noMain = () => Promise.reject(new Error('The test has no main to merge into.'));
  const deps: PipelineDeps & MergeDeps = {
    ...{ clock, ids, store, tracer, merges: pipelines.mergeStore },
    main: options.main ?? { merge: noMain, findMerge: noMain },
  };
  const [orgId, projectId] = [OrgId.generate(ids), ProjectId.generate(ids)];
  const reviewerId = UserId.generate(ids);
  const defaultReviewer: string = reviewerId;
  const draft = createTicket(deps, {
    ...{ projectId, createdBy: reviewerId, title: 'Add a greeting', description: '' },
    lane: 'backend',
  });
  const { ticket } = parsed(
    markReady(deps, {
      ...parsed(draft).ticket,
      key: ticketKey(parsed(parseProjectKey('EXAMPLE')), 1),
    }),
  );
  pipelines.tickets.set(ticket.id, ticket);

  const results = [...options.results];
  const decisions = [...(options.decisions ?? [])];
  /** The workflow the test starts, which each decision is signalled to. */
  const workflowId = `ticket-${randomUUID()}`;
  const attempts: AgentStageRequest[] = [];
  const tokens = new Map<StageJobId, Uint8Array>();

  /** Ends the attempt that waits for the job, as the worker's outbox consumer does. */
  const reportJob = async (jobId: StageJobId): Promise<void> => {
    const [job, token] = [pipelines.jobs.get(jobId), tokens.get(jobId)];
    const verdict = job && stageVerdict(job, agentStageRole(job.stage));
    if (verdict === undefined || token === undefined) {
      throw new Error('The job has not ended.');
    }
    await (verdict.kind === 'failed'
      ? client.activity.fail(
          token,
          ApplicationFailure.create({
            message: verdict.reason,
            type: stageFailedType,
            nonRetryable: !verdict.retryable,
          }),
        )
      : client.activity.complete(token, stageReport(jobId, verdict)));
  };
  const endJob = async (jobId: StageJobId, result: StageJobResult): Promise<void> => {
    const queued = pipelines.jobs.get(jobId);
    if (queued === undefined) {
      throw new Error('The job does not exist.');
    }
    const holder = RunnerId.generate(ids);
    const durationMs = parsed(parseLeaseDuration(30_000));
    const { job } = parsed(
      claimStageJob(queued, deps, { runner: holder, engine: simulatedEngine, durationMs }),
    );
    const { fencingToken } = job.lease;
    const ended = parsed(completeStageJob(job, clock, { holder, fencingToken, result }));
    pipelines.jobs.set(jobId, ended.job);
    await reportJob(jobId);
  };

  /** Records the scripted decision on the review, then tells the workflow, as the outbox does. */
  const decide = async (reviewId: ReviewId, scripted: ScriptedDecision): Promise<void> => {
    const reviewerId = scripted.reviewerId ?? defaultReviewer;
    const decidedBy = UserId.parse(reviewerId);
    if (decidedBy.ok) {
      const verdict =
        scripted.decision === 'approved'
          ? ({ kind: 'approved' } as const)
          : ({
              kind: 'changes_requested',
              comment: parsed(parseReviewComment(scripted.comment ?? 'Example change.')),
            } as const);
      parsed(
        await decideTicketReview(
          { clock, store, tracer },
          {
            ...{ projectId, ticketId: ticket.id, reviewId, commit: scripted.commit },
            ...{ verdict, decidedBy: decidedBy.value, traceId: exampleTraceId },
          },
        ),
      );
    }
    await client.workflow
      .getHandle(workflowId)
      .signal(reviewDecidedSignal, { reviewId, decision: scripted.decision, reviewerId });
  };

  const activities = createPipelineActivities({
    readPipeline:
      options.readPipeline ??
      (() => Promise.resolve({ kind: 'ready', baseCommit: commitOf(0xba5e), stages })),
    random: { nextUint32: () => 0 },
    steps: {
      enterStage: (request) => enterStage(deps, request),
      finishTicket: (request) => finishTicket(deps, request),
      blockTicket: (request) => blockTicket(deps, request),
      readWait: (request) => readStageWait(deps, request),
      mergeTicket: (request, signal) => mergeTicket(deps, request, signal),
      giveUpMerge: (request, signal) => giveUpMerge(deps, request, signal),
      openReview: async (request) => {
        const opened = await openTicketReview(deps, request);
        const index = decisions.findIndex((scripted) => scripted.commit === request.commit);
        const [scripted] = index === -1 ? [] : decisions.splice(index, 1);
        if (opened.ok && opened.value.status === 'open' && scripted !== undefined) {
          await decide(opened.value.id, scripted);
        }
        return opened;
      },
      startStageAttempt: async (request) => {
        attempts.push(request);
        const started = await startAttempt(deps, request);
        if (started.ok && started.value.kind === 'queued') {
          const { jobId } = started.value;
          tokens.set(jobId, request.taskToken);
          const result = results.shift();
          if (result === undefined) {
            throw new Error('The test scripted no result for this job.');
          }
          if (result !== 'silent') {
            await endJob(jobId, result);
          }
        }
        return started;
      },
    },
  });
  return {
    activities,
    input: { orgId, projectId, ticketId: ticket.id, traceId: exampleTraceId },
    workflowId,
    reviewerId,
    reviews: pipelines.reviews,
    /** What each attempt at an agent stage was asked. */
    attempts,
    events: pipelines.events,
    jobs: pipelines.jobs,
    attachments: pipelines.attachments,
    ticket: () => pipelines.tickets.get(ticket.id),
    /** Moves the ticket as someone outside the pipeline would. */
    blockByHand: () =>
      blockTicket(deps, {
        projectId,
        ticketId: ticket.id,
        traceId: exampleTraceId,
        reason: 'Stopped by hand.',
      }),
    reportJob,
    /** Ends the first job, one the test scripted as `silent`. */
    endFirstJob: async (result: StageJobResult) => {
      const [jobId] = pipelines.jobs.keys();
      if (jobId === undefined) {
        throw new Error('No job is queued yet.');
      }
      await endJob(jobId, result);
    },
  };
}
