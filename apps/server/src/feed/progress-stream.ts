// A job's progress, live, as server-sent events (ADR 0038). It runs on the live feed's machinery
// (ADR 0023), shares its read slots and limits, and is woken by the progress channel as well as
// the outbox's, so it learns at once when its job ends.
import {
  checkMember,
  maxProgressPageSize,
  resolveMember,
  type ProgressRecord,
  type RunReader,
  type SessionDeps,
} from '@crewboard/app';
import { OrgId, RunId, StageJobId, type Random } from '@crewboard/kernel';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { sessionTokenOf } from '../auth/cookies.ts';
import type { RateLimiter } from '../http/rate-limit.ts';
import { countSessionRequest } from '../auth/session-context.ts';
import { copyHeaders } from './headers.ts';
import type { FeedConfig } from '../config.ts';
import { domainProblem, problemResponse, sendProblem, serverProblem } from '../http/problems.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import { progressRecordBody } from '../routes/run-body.ts';
import type { FeedHub } from './hub.ts';
import { feedStart } from './position.ts';
import type { FeedReadLimiter } from './read-limiter.ts';
import { startResumableStream } from './stream.ts';
import type { FeedTimers } from './timers.ts';

/** What the progress stream needs, beside what every stream shares. */
export interface ProgressStreamDeps {
  /** Woken by the progress and outbox channels, through the server's one listening connection. */
  readonly hub: FeedHub;
  readonly runs: RunReader;
  readonly limits: FeedConfig;
  readonly timers: FeedTimers;
  readonly sessions: SessionDeps;
  readonly sessionLimiter: RateLimiter;
  readonly random: Random;
  readonly ioTimeoutMs: number;
  /** The live feed's slots: together, every stream uses at most this many connections. */
  readonly reads: FeedReadLimiter;
}

/** One server-sent event: its ID is the entry's `seq`, and `JSON.stringify` keeps it one line. */
export function progressFrame(record: ProgressRecord): string {
  return `id: ${String(record.seq)}\ndata: ${JSON.stringify(progressRecordBody(record))}\n\n`;
}

const seqText = z.string().max(32);

const messages = {
  closed: 'progress stream closed',
  readFailed: 'the progress stream could not read progress',
};

/** Registers `GET /v1/orgs/{org_id}/runs/{run_id}/jobs/{job_id}/progress/stream`. */
export function registerProgressStreamRoute(app: FastifyInstance, deps: ProgressStreamDeps): void {
  app.withTypeProvider<ZodTypeProvider>().get(
    '/v1/orgs/:org_id/runs/:run_id/jobs/:job_id/progress/stream',
    {
      config: { streaming: true },
      schema: {
        summary: 'Streams a job’s progress, live, as server-sent events',
        description:
          "Each event's `id` is the entry's `seq` and its `data` is the entry as JSON, written by an agent: untrusted, show it only as text. Starts after `Last-Event-ID`, else after `after`, else at the job's first entry. Once the job has ended and every entry is sent, an `event: done` arrives and the stream closes. Only members may read it. A comment line arrives at least every heartbeat interval.",
        tags: ['runs'],
        params: z.object({ org_id: z.string(), run_id: z.string(), job_id: z.string() }),
        querystring: z.object({
          after: seqText
            .optional()
            .describe('Start after this entry. First connection only; 0 for the first entry.'),
        }),
        headers: z.object({
          'last-event-id': seqText
            .optional()
            .describe('The seq of the last entry received; browsers send it when they reconnect.'),
        }),
        response: {
          200: {
            description: 'A stream of server-sent events',
            content: { 'text/event-stream': { schema: z.string() } },
          },
          400: problemResponse('An ID or the start position is invalid'),
          401: problemResponse('Nobody is signed in'),
          403: problemResponse('The signed-in person is not a member of the organization'),
          404: problemResponse('The organization has no such run, or the run no such job'),
        },
      },
    },
    async (request, reply) => {
      const orgId = OrgId.parse(request.params.org_id);
      const runId = RunId.parse(request.params.run_id);
      const jobId = StageJobId.parse(request.params.job_id);
      if (!orgId.ok) {
        return sendProblem(reply, domainProblem(request, orgId.error));
      }
      if (!runId.ok) {
        return sendProblem(reply, domainProblem(request, runId.error));
      }
      if (!jobId.ok) {
        return sendProblem(reply, domainProblem(request, jobId.error));
      }
      const start = feedStart({
        lastEventId: request.headers['last-event-id'],
        after: request.query.after,
      });
      if (!start.ok) {
        return sendProblem(
          reply,
          serverProblem(request, 'InvalidFeedPosition', start.error.message),
        );
      }
      const token = sessionTokenOf(request);
      if (token === undefined) {
        return sendProblem(
          reply,
          serverProblem(request, 'Unauthenticated', 'Sign in to continue.'),
        );
      }
      const signal = AbortSignal.any([
        requestSignalOf(request),
        AbortSignal.timeout(deps.ioTimeoutMs),
      ]);
      const member = await resolveMember(deps.sessions, { token, orgId: orgId.value }, signal);
      // Opening a stream counts; its own re-checks do not.
      if (member.ok || member.error.code === 'NotAMember') {
        countSessionRequest(deps.sessionLimiter, token);
      }
      if (!member.ok) {
        return sendProblem(reply, serverProblem(request, member.error.code, member.error.message));
      }
      const afterSeq = start.value.kind === 'after' ? start.value.seq : 0;
      // Refused before the stream starts, so a wrong link answers 404 rather than an empty stream.
      const exists = await deps.runs.readProgress(
        orgId.value,
        runId.value,
        jobId.value,
        { afterSeq, limit: 1 },
        signal,
      );
      if (!exists.ok) {
        return sendProblem(reply, domainProblem(request, exists.error));
      }

      reply.hijack();
      copyHeaders(reply);
      const subscription: { closed: boolean; unsubscribe?: () => void } = { closed: false };
      const subscriber = startResumableStream(
        {
          isAuthorized: async (checkSignal) =>
            (await checkMember(deps.sessions, { token, orgId: orgId.value }, checkSignal)).ok,
          reads: deps.reads,
          limits: deps.limits,
          ioTimeoutMs: deps.ioTimeoutMs,
          timers: deps.timers,
          random: deps.random,
          log: request.log,
        },
        {
          batchSize: maxProgressPageSize,
          read: async (after, readSignal) => {
            const page = await deps.runs.readProgress(
              orgId.value,
              runId.value,
              jobId.value,
              { afterSeq: after, limit: maxProgressPageSize },
              readSignal,
            );
            if (!page.ok) {
              // A job's row is never deleted, so one that vanished is a fault.
              throw new Error(page.error.message);
            }
            return { items: page.value.entries, ended: page.value.jobEnded };
          },
          frame: progressFrame,
          seqOf: (record) => record.seq,
          messages,
        },
        {
          afterSeq,
          response: reply.raw,
          signal: requestSignalOf(request),
          onClose: () => {
            subscription.closed = true;
            subscription.unsubscribe?.();
          },
        },
      );
      const unsubscribe = deps.hub.subscribe(orgId.value, subscriber);
      if (subscription.closed) {
        unsubscribe();
        return reply;
      }
      subscription.unsubscribe = unsubscribe;
      request.log.info({ after_seq: afterSeq }, 'progress stream opened');
      // Progress reported between the check and subscribing raised no wake here.
      subscriber.wake();
      return reply;
    },
  );
}
