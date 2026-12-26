import {
  checkRepositoryFetch,
  claimNextJob,
  completeJob,
  releaseJob,
  renewJobLease,
  type AgentProfileReader,
  type AgentProfileStore,
  type BriefReader,
  type CapabilityTokens,
  type ProgressStore,
  type RunBranches,
  type RunnerRegistry,
  type StageJobReader,
  type StageJobStore,
  type Tracer,
  type RunReader,
} from '@crewboard/app';
import type { OrgTransaction } from '@crewboard/db';
import {
  defaultRoleLimits,
  defaultRunnerEngines,
  parseRunnerEngines,
  parseStageJobResult,
  runBranchName,
  runLimitsJson,
  stageJobReleaseReasons,
  ticketIdOf,
  type CapabilityLifetimeMs,
  type LeasedStageJob,
  type LeaseDurationMs,
} from '@crewboard/domain';
import { assertNever, type Clock, type IdGenerator, type StageJobId } from '@crewboard/kernel';
import { contractOf } from '@crewboard/role-contracts';
import { inRemoteTrace } from '@crewboard/telemetry';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { runnerContextOf } from '../auth/runner-credentials.ts';
import {
  fencedRunnerRead,
  fencedRunnerRoute,
  fencingTokenField,
  fencingTokenHeader,
} from '../http/fenced-write.ts';
import { resultResponse, writeRoute, type WriteDeps } from '../http/idempotency.ts';
import type { FeedHub } from '../feed/hub.ts';
import { domainProblem, problemResponse, sendProblem, serverProblem } from '../http/problems.ts';
import type { RateLimiter } from '../http/rate-limit.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import type { AgentToolConfig } from '../mcp/tool-call.ts';
import {
  bundleRetryAfterSeconds,
  bundleStream,
  type RepositoryBundler,
} from '../repositories/bundles.ts';
import { eventSeqHeader } from './projects.ts';
import { reportedEngines, reportedProblem } from './runner-contract.ts';
import { runLimitsSchema } from './run-limits-body.ts';
import { completionBody, rawResultOf } from './run-result-body.ts';
import { registerRunRoutes } from './stage-job-runs.ts';

/** What the stage-job routes, and the tools of the jobs' agents, need from the composition root. */
export interface StageJobRouteConfig {
  /** Stage jobs inside a runner's write transaction, which also records its key. */
  readonly stageJobStoreIn: (transaction: OrgTransaction) => StageJobStore;
  /** The trace a claimed job was queued in, for its runner to continue (ADR 0039). */
  readonly jobTraceparentIn: (
    transaction: OrgTransaction,
    jobId: StageJobId,
  ) => Promise<string | null>;
  /** From CREWBOARD_LEASE_DURATION_MS. */
  readonly leaseDurationMs: LeaseDurationMs;
  /** Reads a job outside any write, to check a repository fetch. */
  readonly stageJobReader: StageJobReader;
  /** Builds the bundle of a job's repository, capped and timed (ADR 0028). */
  readonly bundler: RepositoryBundler;
  /** A job's progress inside a runner's write transaction. */
  readonly progressStoreIn: (transaction: OrgTransaction) => ProgressStore;
  /** Reads and writes runs' branches, the server's only git writes (ADR 0029). */
  readonly branches: RunBranches;
  /** Signs runs' capability tokens (ADR 0011). */
  readonly capabilityTokens: CapabilityTokens;
  /** From CREWBOARD_CAPABILITY_LIFETIME_MS. */
  readonly capabilityLifetimeMs: CapabilityLifetimeMs;
  /** What the jobs' agents read and write through the board's tools. */
  readonly agentTools: AgentToolConfig;
  /** Caps how often each run's agent may call. */
  readonly agentCallLimiter: RateLimiter;
  /** From CREWBOARD_RUN_BRANCH_MAX_BYTES. */
  readonly maxBranchBytes: number;
  /** The server's own temporary folder, where a pushed bundle waits while it is checked. */
  readonly tempDir: string;
  /** Runs read for members, in pages and live (ADR 0038). */
  readonly runReader: RunReader;
  /** From CREWBOARD_TRACE_URL_TEMPLATE; without it, runs link to no trace. */
  readonly traceUrlTemplate: string | undefined;
  /** Fed by the server's one listening connection (start.ts), to wake progress streams. */
  readonly progressHub: FeedHub;
  /** Which engines may fill each role: read by members, edited by admins (ADR 0043). */
  readonly agentProfiles: {
    readonly reader: AgentProfileReader;
    /** The profile inside an admin's write transaction. */
    readonly storeIn: (transaction: OrgTransaction) => AgentProfileStore;
  };
}

export interface StageJobRouteDeps extends StageJobRouteConfig {
  readonly writeDeps: WriteDeps;
  readonly registry: RunnerRegistry;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly tracer: Tracer;
  readonly traceId: () => string;
  /** Planners' briefs, for the runner's fenced read (ADR 0037). */
  readonly briefReader: BriefReader;
}

const tags = ['stage jobs'];

/** The media type of a git bundle, as the repository endpoint answers it. */
const bundleContentType = 'application/x-git-bundle';

const credentialNote =
  'For runners only: send the runner credential as a bearer token. A session cookie is ignored.';

const leaseSchema = z.object({
  fencing_token: z.number().int().describe('Send it with every write on the job.'),
  expires_at: z
    .string()
    .describe('UTC, ISO 8601. Renew before then, or another runner may claim the job.'),
  lease_duration_ms: z
    .number()
    .int()
    .describe('How long each claim or renewal lasts. Renew every third of it.'),
});

const claimedSchema = z.object({
  job: z.object({
    id: z.string(),
    project_id: z.string(),
    kind: z
      .enum(['ticket', 'brief'])
      .describe(
        'ticket: a stage of a ticket’s pipeline. brief: a planner’s run, which proposes a plan for the brief through the propose_plan tool and changes no code (ADR 0037).',
      ),
    ticket_id: z.string().nullable().describe('The ticket of a ticket’s job; null for a brief’s.'),
    brief_id: z.string().nullable().describe('The brief of a planner’s job; null for a ticket’s.'),
    run_id: z.string(),
    stage: z.string().describe('The stage to run, such as build, or plan for a brief.'),
    attempt: z.number().int().describe('1 for the stage’s first attempt.'),
    engine: z
      .string()
      .describe(
        'The engine to run it with, by name: the first of its role’s engines the runner reported. Run no other in its place.',
      ),
    contract: z
      .object({
        version: z.number().int().describe('The version of the contract, recorded on the job.'),
        instructions: z
          .string()
          .describe(
            'The start of the agent’s prompt. Replace each {{id}} with one random ID made for the job, and put the untrusted text after it between tags that carry that ID.',
          ),
        permissions: z
          .object({
            change_files: z.boolean(),
            run_commands: z.boolean(),
            use_network: z.boolean(),
          })
          .describe('What to allow when the agent asks. Refuse everything else.'),
      })
      .describe('What the job’s role is told and may do (ADR 0044).'),
    base_commit: z
      .string()
      .describe(
        'The commit to start from: on the project’s main, or on the branch of base_run_id. GET the job’s repository to fetch it.',
      ),
    base_run_id: z
      .string()
      .nullable()
      .describe(
        'The ticket’s earlier run whose branch, crewboard/<ticket_id>/<base_run_id>, holds base_commit; null when main does.',
      ),
    limits: runLimitsSchema.describe(
      'What the agent may use (ADR 0049). Stop it as soon as it goes past any of them.',
    ),
    base_tests_passed: z
      .boolean()
      .describe(
        'For a job that checks work: whether the tests passed on base_commit when it was built. If they then fail and the agent changed nothing, run them once more from clean files (ADR 0050).',
      ),
    traceparent: z
      .string()
      .nullable()
      .describe(
        'The W3C traceparent of the trace the job was queued in. Send it as the traceparent header on the job’s calls, and give it to the agent, so they join that trace.',
      ),
  }),
  lease: leaseSchema,
});

const fencedProblems = {
  404: 'The organization has no such stage job',
  409: 'StaleLease: another runner holds the job now. LeaseExpired: the lease ran out. Stop work on the job either way.',
};

function leaseJson(job: LeasedStageJob, leaseDurationMs: LeaseDurationMs) {
  return {
    fencing_token: job.lease.fencingToken,
    expires_at: new Date(job.lease.expiresAtEpochMs).toISOString(),
    lease_duration_ms: leaseDurationMs,
  };
}

function contractJson(job: LeasedStageJob) {
  const { version, instructions, permissions } = contractOf(job.role, job.contractVersion);
  return {
    version,
    instructions,
    permissions: {
      change_files: permissions.changeFiles,
      run_commands: permissions.runCommands,
      use_network: permissions.useNetwork,
    },
  };
}

/** The runner's side of stage jobs: claiming one, renewing its lease, and giving it back done or not. */
export function registerStageJobRoutes(app: FastifyInstance, deps: StageJobRouteDeps): void {
  const caller = {
    kind: 'runner' as const,
    contextOf: runnerContextOf({ clock: deps.clock, registry: deps.registry, tracer: deps.tracer }),
  };
  const useCaseDeps = (transaction: OrgTransaction) => ({
    clock: deps.clock,
    ids: deps.ids,
    tracer: deps.tracer,
    store: deps.stageJobStoreIn(transaction),
    leaseDurationMs: deps.leaseDurationMs,
  });

  writeRoute(app, deps.writeDeps, {
    method: 'POST',
    url: '/v1/orgs/:org_id/stage-jobs/claim',
    caller,
    summary: 'A runner claims the oldest stage job waiting to run',
    description: `${credentialNote} The job is one whose role the runner has an engine for, by the organization’s agent profile. Answers 204 when none is waiting. Otherwise the job is the runner's until its lease runs out; Crewboard-Event-Seq holds the seq of its stage_job.claimed event.`,
    tags,
    params: z.object({ org_id: z.string() }),
    // A runner of an earlier release sends no body, which Fastify hands over as null.
    body: z
      .object({
        engines: reportedEngines.optional(),
        downloads_dependencies: z
          .boolean()
          .optional()
          .describe(
            'Whether a project’s setup can download dependencies on the runner (ADR 0054). Never send which addresses it lists.',
          ),
        problem: reportedProblem
          .optional()
          .describe(
            'What keeps the runner from working. It is shown on the Agents page, and the runner is given no job. Left out when nothing does.',
          ),
        beside_turn_ms: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            'The most time the runner’s settings allow a run beside its agent’s turn: fetching, starting, pushing, three setups and two test runs. The server takes the job back only after the turn’s limit and this. Without it, 58 hours, which is also the most.',
          ),
      })
      .nullish(),
    response: {
      200: claimedSchema,
      204: z.null().describe('No job is waiting. Claim again after a pause.'),
    },
    problems: {
      422: 'The name of an engine is invalid, or the Idempotency-Key was used for another request',
    },
    handler: async ({ request, body, context, transaction }) => {
      if (context.principal.kind !== 'runner') {
        throw new Error('A runner route ran for another caller.');
      }
      const engines = parseRunnerEngines(body?.engines ?? defaultRunnerEngines);
      if (!engines.ok) {
        return resultResponse(request, engines, { status: 200 });
      }
      const claimed = await claimNextJob(useCaseDeps(transaction), {
        runnerId: context.principal.runnerId,
        engines: engines.value,
        ...(body?.downloads_dependencies === undefined
          ? {}
          : { downloadsDependencies: body.downloads_dependencies }),
        ...(body?.problem === undefined ? {} : { problem: body.problem }),
        ...(body?.beside_turn_ms === undefined ? {} : { besideTurnMs: body.beside_turn_ms }),
        traceId: deps.traceId(),
      });
      if (claimed.kind === 'none') {
        return { status: 204 };
      }
      const { job } = claimed;
      const traceparent = await deps.jobTraceparentIn(transaction, job.id);
      if (traceparent !== null) {
        // The claim's request cannot know which job it gets, so the job's trace records it here.
        await inRemoteTrace({ traceparent }, () =>
          deps.tracer.inActiveSpan('stage_job.claimed', (span) => {
            span.setAttribute('crewboard.run.id', job.runId);
            span.setAttribute(
              job.subject.kind === 'ticket' ? 'crewboard.ticket.id' : 'crewboard.brief.id',
              job.subject.kind === 'ticket' ? job.subject.ticketId : job.subject.briefId,
            );
            return Promise.resolve();
          }),
        );
      }
      return {
        status: 200,
        headers: { [eventSeqHeader]: String(claimed.eventSeq) },
        body: {
          job: {
            id: job.id,
            project_id: job.projectId,
            kind: job.subject.kind,
            ticket_id: job.subject.kind === 'ticket' ? job.subject.ticketId : null,
            brief_id: job.subject.kind === 'brief' ? job.subject.briefId : null,
            run_id: job.runId,
            stage: job.stage,
            attempt: job.attempt,
            engine: claimed.engine,
            contract: contractJson(job),
            base_commit: job.baseCommit,
            base_run_id: job.baseRunId,
            limits: runLimitsJson(job.limits ?? defaultRoleLimits[job.role]),
            base_tests_passed: claimed.baseTestsPassed,
            traceparent,
          },
          lease: leaseJson(job, deps.leaseDurationMs),
        },
      };
    },
  });

  fencedRunnerRoute(
    app,
    { ...deps.writeDeps, caller },
    {
      method: 'POST',
      url: '/v1/orgs/:org_id/stage-jobs/:job_id/renew',
      summary: 'A runner extends its lease on a job it is working on',
      description: `${credentialNote} The lease lasts lease_duration_ms from now. Records no event.`,
      tags,
      body: z.object({ fencing_token: fencingTokenField }),
      response: { 200: z.object({ lease: leaseSchema }) },
      problems: fencedProblems,
      handler: async ({ request, transaction, write }) => {
        const renewed = await renewJobLease(useCaseDeps(transaction), write);
        return resultResponse(
          request,
          renewed.ok
            ? { ok: true, value: { lease: leaseJson(renewed.value, deps.leaseDurationMs) } }
            : renewed,
          { status: 200 },
        );
      },
    },
  );

  fencedRunnerRoute(
    app,
    { ...deps.writeDeps, caller },
    {
      method: 'POST',
      url: '/v1/orgs/:org_id/stage-jobs/:job_id/release',
      summary: 'A runner gives a job back unfinished, for another runner to claim',
      description: `${credentialNote} Crewboard-Event-Seq holds the seq of its stage_job.released event.`,
      tags,
      body: z.object({
        fencing_token: fencingTokenField,
        reason: z
          .enum(stageJobReleaseReasons)
          .describe('shutdown: the runner is stopping. runner_error: it could not run the job.'),
      }),
      response: { 204: z.null().describe('Released.') },
      problems: fencedProblems,
      handler: async ({ request, body, transaction, write }) => {
        const released = await releaseJob(useCaseDeps(transaction), {
          ...write,
          reason: body.reason,
          traceId: deps.traceId(),
        });
        return released.ok
          ? { status: 204, headers: { [eventSeqHeader]: String(released.value.eventSeq) } }
          : resultResponse(request, released, { status: 204 });
      },
    },
  );

  fencedRunnerRoute(
    app,
    { ...deps.writeDeps, caller },
    {
      method: 'POST',
      url: '/v1/orgs/:org_id/stage-jobs/:job_id/complete',
      summary: 'A runner finishes a job with its outcome and what the run produced',
      description: `${credentialNote} A run that succeeded names its change, which must be the tip of its pushed branch, and its passed (or not configured) test; its change is null only when it checked the ticket's work and found nothing to change. A run that failed names a reason, and its change and test when it got that far: an empty change is empty_change, a failed test tests_failed, never succeeded. Crewboard-Event-Seq holds the seq of its stage_job.completed event.`,
      tags,
      body: completionBody,
      response: { 204: z.null().describe('Completed.') },
      problems: {
        ...fencedProblems,
        409: `${fencedProblems[409]} RunBranchMissing: the run’s branch does not point at the change’s commit; push it first.`,
        422: 'InvalidRunResult: the result breaks a rule, such as tests_failed without a failed test. IdempotencyKeyReused: the key was already used for a different request.',
      },
      handler: async ({ request, body, transaction, write }) => {
        const result = parseStageJobResult(rawResultOf(body));
        if (!result.ok) {
          return resultResponse(request, result, { status: 204 });
        }
        const completed = await completeJob(
          { ...useCaseDeps(transaction), branches: deps.branches },
          { ...write, result: result.value, traceId: deps.traceId() },
          requestSignalOf(request),
        );
        return completed.ok
          ? { status: 204, headers: { [eventSeqHeader]: String(completed.value.eventSeq) } }
          : resultResponse(request, completed, { status: 204 });
      },
    },
  );

  fencedRunnerRead(
    app,
    { contextOf: caller.contextOf },
    {
      url: '/v1/orgs/:org_id/stage-jobs/:job_id/repository',
      // A build has its own, longer timeout: CREWBOARD_BUNDLE_BUILD_TIMEOUT_MS.
      streaming: true,
      summary: 'A runner fetches the repository of a job it is working on, as a git bundle',
      description: `${credentialNote} Send the lease's fencing token in the ${fencingTokenHeader} header. The bundle holds the project's main and, when the job has a base_run_id, that run's branch; one of them holds the job's base_commit: fetch it into a repository, then check out base_commit. Building a bundle runs git on the server, so a server builds only a few at once; a 503 carries Retry-After.`,
      tags,
      response: {
        200: {
          description: 'The bundle (git bundle format, as `git bundle create` writes it)',
          content: {
            [bundleContentType]: { schema: z.string() },
          },
        },
        503: problemResponse(
          'BundleBuildsBusy: the server is building as many bundles as it may. BundleBuildTimedOut: the build ran too long. Try again after Retry-After.',
        ),
      },
      handler: async ({ request, reply, context, read }) => {
        const signal = requestSignalOf(request);
        const checked = await checkRepositoryFetch(
          { clock: deps.clock, reader: deps.stageJobReader, tracer: deps.tracer },
          { ...read, orgId: context.orgId },
          signal,
        );
        if (!checked.ok) {
          return sendProblem(reply, domainProblem(request, checked.error));
        }
        const job = checked.value;
        const build = await deps.bundler.build(
          {
            orgId: job.orgId,
            projectId: job.projectId,
            baseCommit: job.baseCommit,
            baseBranch:
              job.baseRunId === null ? null : runBranchName(ticketIdOf(job), job.baseRunId),
          },
          signal,
        );
        switch (build.kind) {
          case 'built':
            return reply
              .code(200)
              .type(bundleContentType)
              .header('content-length', build.bundle.sizeBytes)
              .send(bundleStream(build.bundle));
          case 'base-commit-unavailable':
            return sendProblem(
              reply,
              serverProblem(
                request,
                'BaseCommitUnavailable',
                'The job’s base commit is not on its project’s main, nor on the branch of the run it continues from.',
              ),
            );
          case 'busy':
            return sendProblem(
              reply.header('retry-after', bundleRetryAfterSeconds),
              serverProblem(
                request,
                'BundleBuildsBusy',
                'The server is building as many repository bundles as it may. Try again later.',
              ),
            );
          case 'timed-out':
            return sendProblem(
              reply.header('retry-after', bundleRetryAfterSeconds),
              serverProblem(
                request,
                'BundleBuildTimedOut',
                'Building the repository bundle took too long. Try again later.',
              ),
            );
          default:
            return assertNever(build);
        }
      },
    },
  );

  registerRunRoutes(app, {
    writeDeps: deps.writeDeps,
    caller,
    clock: deps.clock,
    tracer: deps.tracer,
    stageJobReader: deps.stageJobReader,
    briefReader: deps.briefReader,
    progressStoreIn: deps.progressStoreIn,
    branches: deps.branches,
    capabilityTokens: deps.capabilityTokens,
    capabilityLifetimeMs: deps.capabilityLifetimeMs,
    maxBranchBytes: deps.maxBranchBytes,
    tempDir: deps.tempDir,
    useCaseDeps,
    credentialNote,
    tags,
    fencedProblems,
  });
}
