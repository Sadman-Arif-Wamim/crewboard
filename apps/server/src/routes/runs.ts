// What members read about runs (ADR 0038): a run's jobs, and a job's progress a page at a time.
// The live view of the same progress is the progress stream (feed/progress-stream.ts). Agents
// write the progress, and runners name themselves, so both are untrusted text.
import {
  maxProgressPageSize,
  readRun,
  readRunProgress,
  type RunReader,
  type Tracer,
} from '@crewboard/app';
import { RunId, StageJobId } from '@crewboard/kernel';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { pathRouteOrganizationHeader, type WriteDeps } from '../http/idempotency.ts';
import { problemResponse, sendProblem, sendResult, serverProblem } from '../http/problems.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import { eventSeqHeader } from './projects.ts';
import { progressPageSchema, progressRecordBody, runBody, runSchema } from './run-body.ts';

/** Runs' storage and configuration, from the composition root. */
export interface RunDeps {
  readonly runReader: RunReader;
  /** Where a trace opens, with `{trace_id}` in it; without it, jobs link to no trace. */
  readonly traceUrlTemplate: string | undefined;
}

export interface RunRouteDeps extends RunDeps {
  readonly writeDeps: WriteDeps;
  readonly tracer: Tracer;
}

const tags = ['runs'];
const runPath = '/v1/orgs/:org_id/runs/:run_id';
const headers = z.looseObject({ 'crewboard-org-id': pathRouteOrganizationHeader });
const refusals = {
  400: problemResponse(
    'An ID or a parameter is invalid, or Crewboard-Org-Id names another organization',
  ),
  401: problemResponse('The request does not come from a signed-in person'),
  403: problemResponse('The caller is not a member of the organization'),
};

/** Registers the members' reads of runs. */
export function registerRunRoutes(app: FastifyInstance, deps: RunRouteDeps): void {
  const router = app.withTypeProvider<ZodTypeProvider>();
  const readDeps = { reader: deps.runReader, tracer: deps.tracer };

  router.get(
    runPath,
    {
      schema: {
        summary: 'Shows a run: its jobs, who holds each lease, and where its traces open',
        description:
          'Crewboard-Event-Seq holds the seq of the organization’s latest event when it was read.',
        tags,
        params: z.object({ org_id: z.string(), run_id: z.string() }),
        headers,
        response: {
          200: runSchema,
          ...refusals,
          404: problemResponse('The organization has no such run'),
        },
      },
    },
    async (request, reply) => {
      const signal = requestSignalOf(request);
      const context = await deps.writeDeps.requestContextOf(request, signal, 'path');
      if (!context.ok) {
        return sendProblem(
          reply,
          serverProblem(request, context.error.code, context.error.message),
        );
      }
      const runId = RunId.parse(request.params.run_id);
      if (!runId.ok) {
        return sendResult(request, reply, runId);
      }
      const read = await readRun(
        readDeps,
        { orgId: context.value.orgId, runId: runId.value },
        signal,
      );
      if (!read.ok) {
        return sendResult(request, reply, read);
      }
      reply.header(eventSeqHeader, String(read.value.eventSeq));
      return runBody(read.value, deps.traceUrlTemplate);
    },
  );

  router.get(
    `${runPath}/jobs/:job_id/progress`,
    {
      schema: {
        summary: 'Lists a job’s progress after an entry, a page at a time',
        description:
          'Entries are written by an agent: untrusted, show them only as text. For the live view, open the progress stream.',
        tags,
        params: z.object({ org_id: z.string(), run_id: z.string(), job_id: z.string() }),
        headers,
        querystring: z.object({
          after: z.coerce
            .number()
            .int()
            .min(0)
            .max(Number.MAX_SAFE_INTEGER)
            .default(0)
            .describe('Start after this entry: 0 for the first, then the last page’s last_seq.'),
          limit: z.coerce
            .number()
            .int()
            .min(1)
            .max(maxProgressPageSize)
            .default(maxProgressPageSize)
            .describe('How many entries the page holds at most.'),
        }),
        response: {
          200: progressPageSchema,
          ...refusals,
          404: problemResponse('The organization has no such run, or the run no such job'),
        },
      },
    },
    async (request, reply) => {
      const signal = requestSignalOf(request);
      const context = await deps.writeDeps.requestContextOf(request, signal, 'path');
      if (!context.ok) {
        return sendProblem(
          reply,
          serverProblem(request, context.error.code, context.error.message),
        );
      }
      const runId = RunId.parse(request.params.run_id);
      if (!runId.ok) {
        return sendResult(request, reply, runId);
      }
      const jobId = StageJobId.parse(request.params.job_id);
      if (!jobId.ok) {
        return sendResult(request, reply, jobId);
      }
      const { after, limit } = request.query;
      const page = await readRunProgress(
        readDeps,
        {
          orgId: context.value.orgId,
          runId: runId.value,
          jobId: jobId.value,
          afterSeq: after,
          limit,
        },
        signal,
      );
      if (!page.ok) {
        return sendResult(request, reply, page);
      }
      return {
        items: page.value.entries.map(progressRecordBody),
        last_seq: page.value.entries.at(-1)?.seq ?? after,
        job_ended: page.value.jobEnded,
      };
    },
  );
}
