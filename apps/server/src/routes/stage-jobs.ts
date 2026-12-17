import {
  claimNextJob,
  completeJob,
  releaseJob,
  renewJobLease,
  type RunnerRegistry,
  type StageJobStore,
  type Tracer,
} from '@crewboard/app';
import type { OrgTransaction } from '@crewboard/db';
import {
  stageJobOutcomes,
  stageJobReleaseReasons,
  type LeasedStageJob,
  type LeaseDurationMs,
} from '@crewboard/domain';
import type { Clock, IdGenerator } from '@crewboard/kernel';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { runnerContextOf } from '../auth/runner-credentials.ts';
import { fencedRunnerRoute, fencingTokenField } from '../http/fenced-write.ts';
import { resultResponse, writeRoute, type WriteDeps } from '../http/idempotency.ts';
import { eventSeqHeader } from './projects.ts';

/** What the stage-job routes need from the composition root. */
export interface StageJobRouteConfig {
  /** Stage jobs inside a runner's write transaction, which also records its key. */
  readonly stageJobStoreIn: (transaction: OrgTransaction) => StageJobStore;
  /** From CREWBOARD_LEASE_DURATION_MS. */
  readonly leaseDurationMs: LeaseDurationMs;
}

export interface StageJobRouteDeps extends StageJobRouteConfig {
  readonly writeDeps: WriteDeps;
  readonly registry: RunnerRegistry;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly tracer: Tracer;
  readonly traceId: () => string;
}

const tags = ['stage jobs'];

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
    ticket_id: z.string(),
    run_id: z.string(),
    stage: z.string().describe('The stage of the ticket’s pipeline to run.'),
    attempt: z.number().int().describe('1 for the stage’s first attempt.'),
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
    description: `${credentialNote} Answers 204 when no job is waiting. Otherwise the job is the runner's until its lease runs out; Crewboard-Event-Seq holds the seq of its stage_job.claimed event.`,
    tags,
    params: z.object({ org_id: z.string() }),
    response: {
      200: claimedSchema,
      204: z.null().describe('No job is waiting. Claim again after a pause.'),
    },
    handler: async ({ context, transaction }) => {
      if (context.principal.kind !== 'runner') {
        throw new Error('A runner route ran for another caller.');
      }
      const claimed = await claimNextJob(useCaseDeps(transaction), {
        runnerId: context.principal.runnerId,
        traceId: deps.traceId(),
      });
      if (claimed.kind === 'none') {
        return { status: 204 };
      }
      const { job } = claimed;
      return {
        status: 200,
        headers: { [eventSeqHeader]: String(claimed.eventSeq) },
        body: {
          job: {
            id: job.id,
            project_id: job.projectId,
            ticket_id: job.ticketId,
            run_id: job.runId,
            stage: job.stage,
            attempt: job.attempt,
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
      summary: 'A runner finishes a job with its outcome',
      description: `${credentialNote} Crewboard-Event-Seq holds the seq of its stage_job.completed event.`,
      tags,
      body: z.object({
        fencing_token: fencingTokenField,
        outcome: z.enum(stageJobOutcomes),
      }),
      response: { 204: z.null().describe('Completed.') },
      problems: fencedProblems,
      handler: async ({ request, body, transaction, write }) => {
        const completed = await completeJob(useCaseDeps(transaction), {
          ...write,
          outcome: body.outcome,
          traceId: deps.traceId(),
        });
        return completed.ok
          ? { status: 204, headers: { [eventSeqHeader]: String(completed.value.eventSeq) } }
          : resultResponse(request, completed, { status: 204 });
      },
    },
  );
}
