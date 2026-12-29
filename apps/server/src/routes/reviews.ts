// The human review gate (ADR 0036). A person reads a ticket's open review and its diff, then
// approves or asks for changes, sending back the commit the diff named: a decision on any other
// commit is refused. The server records the decision and its event in one transaction and never
// talks to Temporal; the worker's outbox consumer signals the pipeline. Only signed-in people reach
// these routes: a runner's credential or an agent's token is refused with 401.
import {
  decideTicketReview,
  findTicketReview,
  readTicketReview,
  type ReviewReader,
  type ReviewStore,
} from '@crewboard/app';
import type { OrgTransaction } from '@crewboard/db';
import {
  maxReviewCommentLength,
  parseCommitId,
  parseReviewComment,
  type ReviewVerdict,
} from '@crewboard/domain';
import { map, ProjectId, ReviewId, TicketId, type Result, type UserId } from '@crewboard/kernel';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { pathRouteOrganizationHeader, resultResponse, writeRoute } from '../http/idempotency.ts';
import {
  problemResponse,
  sendProblem,
  sendResult,
  serverProblem,
  type KnownDomainError,
} from '../http/problems.ts';
import { signedInUserOf } from '../http/request-context.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import { diffRetryAfterSeconds, type RunDiffer } from '../repositories/run-diffs.ts';
import { eventSeqHeader } from './projects.ts';
import {
  reviewBody,
  reviewDiffBody,
  reviewDiffSchema,
  reviewSchema,
  reviewSnapshotBody,
  reviewSnapshotSchema,
} from './review-body.ts';
import type { TicketRouteDeps } from './tickets.ts';

/** What the review routes need from the composition root, beside the ticket routes' own. */
export interface ReviewDeps {
  /** Reviews inside a write route's transaction, which also records its idempotency key. */
  readonly reviewStoreIn: (transaction: OrgTransaction) => ReviewStore;
  /** Reviews read in a snapshot of their own, one per request. */
  readonly reviewReader: ReviewReader;
  readonly differ: RunDiffer;
}

const tags = ['reviews'];
const ticketPath = '/v1/orgs/:org_id/projects/:project_id/tickets/:ticket_id';
const commitSchema = z
  .string()
  .regex(/^[0-9a-f]{40}$/, 'A commit ID is 40 lowercase hexadecimal digits.')
  .describe('The commit the diff named: the decision counts only for exactly this work.');

const readProblems = {
  400: problemResponse('An ID is invalid, or Crewboard-Org-Id names another organization'),
  401: problemResponse('The request does not come from a signed-in person'),
  403: problemResponse('The caller is not a member of the organization'),
};

/** The IDs in a review route's path, parsed. */
function idsOf(params: {
  readonly project_id: string;
  readonly ticket_id: string;
  readonly review_id?: string;
}) {
  const projectId = ProjectId.parse(params.project_id);
  const ticketId = TicketId.parse(params.ticket_id);
  const reviewId = ReviewId.parse(params.review_id ?? '');
  return { projectId, ticketId, reviewId };
}

function unavailable(request: FastifyRequest, reply: FastifyReply, timedOut: boolean) {
  return sendProblem(
    reply.header('retry-after', diffRetryAfterSeconds),
    timedOut
      ? serverProblem(request, 'ReviewDiffTimedOut', 'Computing the diff took too long.')
      : serverProblem(request, 'ReviewDiffBusy', 'The server is running as much git as it may.'),
  );
}

/** Registers the endpoints of a ticket's reviews. */
export function registerReviewRoutes(
  app: FastifyInstance,
  deps: TicketRouteDeps & ReviewDeps,
): void {
  const readDeps = { reader: deps.reviewReader, tracer: deps.tracer };
  const router = app.withTypeProvider<ZodTypeProvider>();

  router.get(
    `${ticketPath}/review`,
    {
      schema: {
        summary: 'Shows a ticket’s latest review, and the runs that made and checked its work',
        description:
          'Crewboard-Event-Seq holds the seq of the organization’s latest event when it was read.',
        tags,
        params: z.object({ org_id: z.string(), project_id: z.string(), ticket_id: z.string() }),
        headers: z.looseObject({ 'crewboard-org-id': pathRouteOrganizationHeader }),
        response: {
          200: reviewSnapshotSchema,
          ...readProblems,
          404: problemResponse(
            'There is no such project or ticket, or the ticket was never reviewed',
          ),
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
      const { projectId, ticketId } = idsOf(request.params);
      if (!projectId.ok) {
        return sendResult(request, reply, projectId);
      }
      if (!ticketId.ok) {
        return sendResult(request, reply, ticketId);
      }
      const read = await readTicketReview(
        readDeps,
        { orgId: context.value.orgId, projectId: projectId.value, ticketId: ticketId.value },
        signal,
      );
      if (!read.ok) {
        return sendResult(request, reply, read);
      }
      reply.header(eventSeqHeader, String(read.value.eventSeq));
      return reviewSnapshotBody(read.value);
    },
  );

  router.get(
    `${ticketPath}/reviews/:review_id/diff`,
    {
      schema: {
        summary: 'Shows what a review’s commit changed since its base',
        description:
          'Computed with git within a size and time limit. A change over the size limit lists its files without patches. The text is untrusted: show it only as text.',
        tags,
        params: z.object({
          org_id: z.string(),
          project_id: z.string(),
          ticket_id: z.string(),
          review_id: z.string(),
        }),
        headers: z.looseObject({ 'crewboard-org-id': pathRouteOrganizationHeader }),
        response: {
          200: reviewDiffSchema,
          ...readProblems,
          404: problemResponse('There is no such project, ticket or review'),
          409: problemResponse('ReviewDiffUnavailable: the repository no longer holds the commits'),
          503: problemResponse(
            'ReviewDiffBusy: the server runs as much git as it may. ReviewDiffTimedOut: git ran too long. Try again after Retry-After.',
          ),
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
      const { projectId, ticketId, reviewId } = idsOf(request.params);
      for (const id of [projectId, ticketId, reviewId]) {
        if (!id.ok) {
          return sendResult(request, reply, id);
        }
      }
      if (!projectId.ok || !ticketId.ok || !reviewId.ok) {
        throw new Error('Unreachable: every ID was checked.');
      }
      const orgId = context.value.orgId;
      const found = await findTicketReview(
        readDeps,
        { orgId, projectId: projectId.value, ticketId: ticketId.value, reviewId: reviewId.value },
        signal,
      );
      if (!found.ok) {
        return sendResult(request, reply, found);
      }
      const review = found.value;
      const diff = await deps.differ.diff(
        { orgId, projectId: projectId.value, baseCommit: review.baseCommit, commit: review.commit },
        signal,
      );
      switch (diff.kind) {
        case 'busy':
          return unavailable(request, reply, false);
        case 'timed-out':
          return unavailable(request, reply, true);
        case 'commit-unavailable':
          return sendProblem(
            reply,
            serverProblem(
              request,
              'ReviewDiffUnavailable',
              'The project’s repository does not hold the reviewed commits.',
            ),
          );
        case 'diff':
        case 'too-large':
          // A review's commits never change, so its diff is the same whenever it is read.
          reply.header('cache-control', 'private, max-age=300');
          return reviewDiffBody(review, diff);
      }
    },
  );

  const decisionParams = z.object({
    org_id: z.string(),
    project_id: z.string(),
    ticket_id: z.string(),
    review_id: z.string(),
  });
  const decisionProblems = {
    404: 'There is no such project, ticket or review',
    409: 'ReviewCommitMismatch: the review is of another commit. ReviewClosed: it is closed, or another decision was made. TicketNotInReview: the ticket left review.',
  };

  /** Records the decision in the route's transaction; the outbox tells the pipeline. */
  const decide = async (
    route: {
      readonly request: FastifyRequest;
      readonly transaction: OrgTransaction;
      readonly userId: UserId;
    },
    params: z.infer<typeof decisionParams>,
    commitText: string,
    verdict: Result<ReviewVerdict, KnownDomainError>,
  ) => {
    const { request, transaction, userId } = route;
    const { projectId, ticketId, reviewId } = idsOf(params);
    const commit = parseCommitId(commitText);
    for (const parsed of [projectId, ticketId, reviewId, commit, verdict]) {
      if (!parsed.ok) {
        return resultResponse(request, parsed, { status: 200 });
      }
    }
    if (!projectId.ok || !ticketId.ok || !reviewId.ok || !commit.ok || !verdict.ok) {
      throw new Error('Unreachable: every value was checked.');
    }
    const decided = await decideTicketReview(
      { clock: deps.clock, store: deps.reviewStoreIn(transaction), tracer: deps.tracer },
      {
        ...{ projectId: projectId.value, ticketId: ticketId.value, reviewId: reviewId.value },
        ...{ commit: commit.value, verdict: verdict.value, decidedBy: userId },
        traceId: deps.traceId(),
      },
    );
    return resultResponse(
      request,
      map(decided, ({ review, ticketKey }) => ({ review: reviewBody(review, ticketKey) })),
      {
        status: 200,
        headers: decided.ok ? { [eventSeqHeader]: String(decided.value.eventSeq) } : {},
      },
    );
  };

  writeRoute(app, deps.writeDeps, {
    method: 'POST',
    url: `${ticketPath}/reviews/:review_id/approve`,
    organization: 'path',
    summary: 'Approves exactly the commit a person reviewed',
    description:
      'Answers 200 with the decided review once it is recorded. Crewboard-Event-Seq holds the seq of its ticket.review_decided event. The pipeline learns of it from the outbox, so the ticket moves on shortly after.',
    tags,
    params: decisionParams,
    body: z.object({ commit: commitSchema }),
    response: { 200: z.object({ review: reviewSchema }) },
    problems: {
      ...decisionProblems,
      422: 'The Idempotency-Key was already used for a different request',
    },
    handler: ({ request, params, body, context, transaction }) =>
      decide({ request, transaction, userId: signedInUserOf(context) }, params, body.commit, {
        ok: true,
        value: { kind: 'approved' },
      }),
  });

  writeRoute(app, deps.writeDeps, {
    method: 'POST',
    url: `${ticketPath}/reviews/:review_id/request-changes`,
    organization: 'path',
    summary: 'Asks for changes to exactly the commit a person reviewed',
    description:
      'Answers 200 with the decided review once it is recorded. The comment goes to the next build as its notes, never into events. Crewboard-Event-Seq holds the seq of its ticket.review_decided event.',
    tags,
    params: decisionParams,
    body: z.object({
      commit: commitSchema,
      // Generous: the domain parses the comment, and its message says what is allowed.
      comment: z
        .string()
        .max(maxReviewCommentLength * 4)
        .describe(`What to change: 1 to ${String(maxReviewCommentLength)} characters.`),
    }),
    response: { 200: z.object({ review: reviewSchema }) },
    problems: {
      ...decisionProblems,
      422: 'The comment is invalid, or the Idempotency-Key was already used for a different request',
    },
    handler: ({ request, params, body, context, transaction }) =>
      decide(
        { request, transaction, userId: signedInUserOf(context) },
        params,
        body.commit,
        map(parseReviewComment(body.comment), (comment) => ({
          kind: 'changes_requested' as const,
          comment,
        })),
      ),
  });
}
