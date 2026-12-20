import { checkMember, resolveMember, type RunReader, type SessionDeps } from '@crewboard/app';
import { OrgId, type Random } from '@crewboard/kernel';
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
import type { FeedHub } from './hub.ts';
import { feedStart } from './position.ts';
import { registerProgressStreamRoute } from './progress-stream.ts';
import { createReadLimiter } from './read-limiter.ts';
import { startEventStream, type FeedEvents } from './stream.ts';
import type { FeedTimers } from './timers.ts';

/** What the live feed needs from the composition root. */
export interface FeedDeps {
  /** Fed by the server's one listening connection (start.ts). */
  readonly hub: FeedHub;
  readonly events: FeedEvents;
  readonly limits: FeedConfig;
  readonly timers: FeedTimers;
}

export interface FeedRouteDeps extends FeedDeps {
  /** Jobs' progress, for their streams. */
  readonly runs: RunReader;
  /** Jobs' progress streams, woken by the progress and outbox channels (ADR 0038). */
  readonly progressHub: FeedHub;
  readonly sessions: SessionDeps;
  readonly sessionLimiter: RateLimiter;
  readonly random: Random;
  /** The longest one read or authorization check may take. */
  readonly ioTimeoutMs: number;
}

const seqText = z.string().max(32);

/**
 * Registers `GET /v1/orgs/{org_id}/events/stream`, the live feed (ADR 0023), and the progress
 * streams of jobs (ADR 0038), which share its read slots.
 */
export function registerFeedRoutes(app: FastifyInstance, deps: FeedRouteDeps): void {
  // Streams never finish on their own, so they are ended before the server waits for requests
  // to drain. Clients reconnect with Last-Event-ID and lose nothing.
  app.addHook('preClose', (done) => {
    deps.hub.closeAll();
    deps.progressHub.closeAll();
    done();
  });
  // One for the server: together, its streams use at most this many pool connections.
  const reads = createReadLimiter({
    maxConcurrent: deps.limits.maxConcurrentReads,
    clock: deps.sessions.clock,
    // A read or check that waits longer for a slot than it may take to run is starved.
    slowWaitMs: deps.ioTimeoutMs,
    log: app.log,
  });
  registerProgressStreamRoute(app, {
    hub: deps.progressHub,
    runs: deps.runs,
    limits: deps.limits,
    timers: deps.timers,
    sessions: deps.sessions,
    sessionLimiter: deps.sessionLimiter,
    random: deps.random,
    ioTimeoutMs: deps.ioTimeoutMs,
    reads,
  });

  app.withTypeProvider<ZodTypeProvider>().get(
    '/v1/orgs/:org_id/events/stream',
    {
      config: { streaming: true },
      schema: {
        summary: "Streams the organization's events, live, as server-sent events",
        description:
          "Each event's `id` is its `seq` and its `data` is the event envelope as JSON, upcast to " +
          'the latest version of its type. Starts after `Last-Event-ID`, else after `after`, else ' +
          "after the organization's latest event. Only members may read it. A comment line " +
          'arrives at least every heartbeat interval, so an idle connection stays open.',
        tags: ['events'],
        params: z.object({ org_id: z.string() }),
        querystring: z.object({
          after: seqText
            .optional()
            .describe(
              'Start after this seq, such as the one a page loaded at. First connection only.',
            ),
        }),
        headers: z.object({
          'last-event-id': seqText
            .optional()
            .describe('The seq of the last event received; browsers send it when they reconnect.'),
        }),
        response: {
          200: {
            description: 'A stream of server-sent events',
            content: { 'text/event-stream': { schema: z.string() } },
          },
          400: problemResponse('The organization ID or the start position is invalid'),
          401: problemResponse('Nobody is signed in'),
          403: problemResponse('The signed-in person is not a member of the organization'),
        },
      },
    },
    async (request, reply) => {
      const orgId = OrgId.parse(request.params.org_id);
      if (!orgId.ok) {
        return sendProblem(reply, domainProblem(request, orgId.error));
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
      const afterSeq =
        start.value.kind === 'after'
          ? start.value.seq
          : await deps.events.lastSeq(orgId.value, signal);

      reply.hijack();
      copyHeaders(reply);
      // The stream can close before it is subscribed, if the client leaves at once.
      const subscription: { closed: boolean; unsubscribe?: () => void } = { closed: false };
      const subscriber = startEventStream(
        {
          events: deps.events,
          isAuthorized: async (checkSignal) =>
            (await checkMember(deps.sessions, { token, orgId: orgId.value }, checkSignal)).ok,
          reads,
          limits: deps.limits,
          ioTimeoutMs: deps.ioTimeoutMs,
          timers: deps.timers,
          random: deps.random,
          log: request.log,
        },
        {
          orgId: orgId.value,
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
      request.log.info({ after_seq: afterSeq }, 'live feed opened');
      // Events written between reading the position and subscribing raised no wake here.
      subscriber.wake();
      return reply;
    },
  );
}
