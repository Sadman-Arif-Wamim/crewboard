// Briefs and their plans (ADR 0037). A person submits a brief, and a planner run proposes a plan
// for it; a person then approves or rejects exactly the proposal they saw, by its ID. Approving
// creates the plan's tickets, Ready, in the route's one transaction. Only signed-in people reach
// these routes: a runner's credential or an agent's token is refused with 401.
import {
  approveBriefPlan,
  defaultPageSize,
  listPlanBriefs,
  maxPageSize,
  readPlanBrief,
  rejectBriefPlan,
  submitPlanBrief,
  type BriefReader,
  type BriefStore,
} from '@crewboard/app';
import type { OrgTransaction } from '@crewboard/db';
import { maxBriefTextLength, maxNameLength, maxPlanRejectionReasonLength } from '@crewboard/domain';
import {
  BriefId,
  map,
  ok,
  PlanProposalId,
  ProjectId,
  type Clock,
  type IdGenerator,
  type UserId,
} from '@crewboard/kernel';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  pathRouteOrganizationHeader,
  resultResponse,
  writeRoute,
  type WriteDeps,
} from '../http/idempotency.ts';
import { problemResponse, sendProblem, sendResult, serverProblem } from '../http/problems.ts';
import { signedInUserOf } from '../http/request-context.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import type { Tracer } from '@crewboard/app';
import { briefBody, briefSchema, briefSnapshotBody, briefSnapshotSchema } from './brief-body.ts';
import { idCursor, parseIdCursor } from './id-cursor.ts';
import { eventSeqHeader } from './projects.ts';

/** Briefs' storage, from the composition root. */
export interface BriefDeps {
  /** Briefs inside a write route's transaction, which also records its idempotency key. */
  readonly briefStoreIn: (transaction: OrgTransaction) => BriefStore;
  /** Briefs read in a snapshot of their own, one per request. */
  readonly briefReader: BriefReader;
}

/** What the brief routes need, beside the storage. */
export interface BriefRouteDeps extends BriefDeps {
  readonly writeDeps: WriteDeps;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly tracer: Tracer;
  readonly traceId: () => string;
}

const tags = ['briefs'];
const projectPath = '/v1/orgs/:org_id/projects/:project_id';
const briefParams = z.object({ org_id: z.string(), project_id: z.string(), brief_id: z.string() });
const proposalIdSchema = z
  .string()
  .describe('The proposal the person looked at: the decision counts only for exactly this plan.');

function idsOf(params: { readonly project_id: string; readonly brief_id: string }) {
  return { projectId: ProjectId.parse(params.project_id), briefId: BriefId.parse(params.brief_id) };
}

/** Registers the endpoints of a project's briefs. */
export function registerBriefRoutes(app: FastifyInstance, deps: BriefRouteDeps): void {
  const router = app.withTypeProvider<ZodTypeProvider>();
  const storeDeps = (transaction: OrgTransaction) => ({
    clock: deps.clock,
    ids: deps.ids,
    tracer: deps.tracer,
    store: deps.briefStoreIn(transaction),
  });

  writeRoute(app, deps.writeDeps, {
    method: 'POST',
    url: `${projectPath}/briefs`,
    organization: 'path',
    summary: 'Submits a brief, for a planner run to turn into a plan of tickets',
    description:
      'Answers 201 with the new brief, still planning. Crewboard-Event-Seq holds the seq of its brief.submitted event; a planner run starts from it shortly after.',
    tags,
    params: z.object({ org_id: z.string(), project_id: z.string() }),
    body: z.object({
      // Generous limits: the domain parses each field, and its messages say what is allowed.
      title: z.string().max(maxNameLength * 4),
      text: z
        .string()
        .max(maxBriefTextLength * 4)
        .describe(`What to build: 1 to ${String(maxBriefTextLength)} characters.`),
    }),
    response: { 201: briefSchema },
    problems: {
      404: 'The organization has no project with that ID',
      409: 'RepositoryNotReady: the project’s repository is still being set up, or its import failed',
      422: 'The title or the text is invalid, or the Idempotency-Key was already used for a different request',
    },
    handler: async ({ request, params, body, context, transaction }) => {
      const projectId = ProjectId.parse(params.project_id);
      if (!projectId.ok) {
        return resultResponse(request, projectId, { status: 201 });
      }
      const submitted = await submitPlanBrief(storeDeps(transaction), {
        projectId: projectId.value,
        submittedBy: signedInUserOf(context),
        title: body.title,
        text: body.text,
        traceId: deps.traceId(),
      });
      return resultResponse(
        request,
        map(submitted, ({ brief }) => briefBody(brief, new Map())),
        {
          status: 201,
          ...(submitted.ok
            ? {
                headers: {
                  location: `/v1/orgs/${context.orgId}/projects/${projectId.value}/briefs/${submitted.value.brief.id}`,
                  [eventSeqHeader]: String(submitted.value.eventSeq),
                },
              }
            : {}),
        },
      );
    },
  });

  router.get(
    `${projectPath}/briefs`,
    {
      schema: {
        summary: 'Lists a project’s briefs, newest first, a page at a time',
        tags,
        params: z.object({ org_id: z.string(), project_id: z.string() }),
        headers: z.looseObject({ 'crewboard-org-id': pathRouteOrganizationHeader }),
        querystring: z.object({
          limit: z.coerce
            .number()
            .int()
            .min(1)
            .max(maxPageSize)
            .default(defaultPageSize)
            .describe('How many briefs the page holds at most.'),
          cursor: z
            .string()
            .max(200)
            .optional()
            .describe(
              'The next_cursor of the previous page, unchanged. Leave it out for the first.',
            ),
        }),
        response: {
          200: z
            .object({
              items: z.array(briefSchema).describe('Newest first.'),
              next_cursor: z
                .string()
                .nullable()
                .describe('Where the next, older page starts; null on the last page.'),
            })
            .describe(
              'A page. Crewboard-Event-Seq holds the seq of the organization’s latest event when it was read.',
            ),
          400: problemResponse(
            'An ID, the limit or the cursor is invalid, or Crewboard-Org-Id names another organization',
          ),
          401: problemResponse('The request does not come from a signed-in person'),
          403: problemResponse('The caller is not a member of the organization'),
          404: problemResponse('There is no such project'),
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
      const projectId = ProjectId.parse(request.params.project_id);
      if (!projectId.ok) {
        return sendResult(request, reply, projectId);
      }
      const { cursor, limit } = request.query;
      const beforeId = cursor === undefined ? ok(undefined) : parseIdCursor(BriefId, cursor);
      if (!beforeId.ok) {
        return sendProblem(reply, serverProblem(request, 'InvalidCursor', beforeId.error.message));
      }
      const page = await listPlanBriefs(
        { reader: deps.briefReader, tracer: deps.tracer },
        { orgId: context.value.orgId, projectId: projectId.value, beforeId: beforeId.value, limit },
        signal,
      );
      if (!page.ok) {
        return sendResult(request, reply, page);
      }
      reply.header(eventSeqHeader, String(page.value.eventSeq));
      return {
        items: page.value.briefs.map((brief) => briefBody(brief, page.value.ticketKeys)),
        next_cursor:
          page.value.nextBeforeId === undefined ? null : idCursor(page.value.nextBeforeId),
      };
    },
  );

  router.get(
    `${projectPath}/briefs/:brief_id`,
    {
      schema: {
        summary: 'Shows a brief and the planner’s latest proposal',
        description:
          'Crewboard-Event-Seq holds the seq of the organization’s latest event when it was read.',
        tags,
        params: briefParams,
        headers: z.looseObject({ 'crewboard-org-id': pathRouteOrganizationHeader }),
        response: {
          200: briefSnapshotSchema,
          400: problemResponse('An ID is invalid, or Crewboard-Org-Id names another organization'),
          401: problemResponse('The request does not come from a signed-in person'),
          403: problemResponse('The caller is not a member of the organization'),
          404: problemResponse('There is no such project or brief'),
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
      const { projectId, briefId } = idsOf(request.params);
      if (!projectId.ok) {
        return sendResult(request, reply, projectId);
      }
      if (!briefId.ok) {
        return sendResult(request, reply, briefId);
      }
      const read = await readPlanBrief(
        { reader: deps.briefReader, tracer: deps.tracer },
        { orgId: context.value.orgId, projectId: projectId.value, briefId: briefId.value },
        signal,
      );
      if (!read.ok) {
        return sendResult(request, reply, read);
      }
      reply.header(eventSeqHeader, String(read.value.eventSeq));
      return briefSnapshotBody(read.value);
    },
  );

  const decisionProblems = {
    404: 'There is no such project, brief or proposal',
    409: 'ProposalSuperseded: the planner proposed again since. BriefDecided: the brief was already decided, or has no plan to decide on.',
  };
  const decisionResponse = z.object({
    brief: briefSchema,
    ticket_ids: z
      .array(z.string())
      .describe('The tickets the approval created, in the plan’s order. Empty on a replay.'),
  });

  /** The parsed IDs of a decision, or the response refusing them. */
  const decisionInput = (
    request: FastifyRequest,
    params: z.infer<typeof briefParams>,
    proposalText: string,
    userId: UserId,
  ) => {
    const { projectId, briefId } = idsOf(params);
    const proposalId = PlanProposalId.parse(proposalText);
    if (!projectId.ok) {
      return { ok: false as const, response: resultResponse(request, projectId, { status: 200 }) };
    }
    if (!briefId.ok) {
      return { ok: false as const, response: resultResponse(request, briefId, { status: 200 }) };
    }
    if (!proposalId.ok) {
      return { ok: false as const, response: resultResponse(request, proposalId, { status: 200 }) };
    }
    return {
      ok: true as const,
      input: {
        ...{ projectId: projectId.value, briefId: briefId.value, proposalId: proposalId.value },
        ...{ decidedBy: userId, traceId: deps.traceId() },
      },
    };
  };

  writeRoute(app, deps.writeDeps, {
    method: 'POST',
    url: `${projectPath}/briefs/:brief_id/approve`,
    organization: 'path',
    summary: 'Approves exactly the plan a person looked at, creating its tickets',
    description:
      'Creates the plan’s tickets and their blockers and makes every ticket Ready, all in one transaction, then answers 200. Crewboard-Event-Seq holds the seq of the last event it recorded. Tickets without blockers start shortly after.',
    tags,
    params: briefParams,
    body: z.object({ proposal_id: proposalIdSchema }),
    response: { 200: decisionResponse },
    problems: {
      ...decisionProblems,
      422: 'The Idempotency-Key was already used for a different request',
    },
    handler: async ({ request, params, body, context, transaction }) => {
      const parsed = decisionInput(request, params, body.proposal_id, signedInUserOf(context));
      if (!parsed.ok) {
        return parsed.response;
      }
      const decided = await approveBriefPlan(storeDeps(transaction), parsed.input);
      return resultResponse(
        request,
        map(decided, ({ brief, ticketIds, ticketKeys }) => ({
          brief: briefBody(brief, ticketKeys),
          ticket_ids: [...ticketIds],
        })),
        {
          status: 200,
          headers: decided.ok ? { [eventSeqHeader]: String(decided.value.eventSeq) } : {},
        },
      );
    },
  });

  writeRoute(app, deps.writeDeps, {
    method: 'POST',
    url: `${projectPath}/briefs/:brief_id/reject`,
    organization: 'path',
    summary: 'Rejects exactly the plan a person looked at',
    description:
      'Final: the brief keeps the reason, and no tickets are created. Crewboard-Event-Seq holds the seq of its plan.rejected event.',
    tags,
    params: briefParams,
    body: z.object({
      proposal_id: proposalIdSchema,
      reason: z
        .string()
        .max(maxPlanRejectionReasonLength * 4)
        .describe(`Why: 1 to ${String(maxPlanRejectionReasonLength)} characters.`),
    }),
    response: { 200: decisionResponse },
    problems: {
      ...decisionProblems,
      422: 'The reason is invalid, or the Idempotency-Key was already used for a different request',
    },
    handler: async ({ request, params, body, context, transaction }) => {
      const parsed = decisionInput(request, params, body.proposal_id, signedInUserOf(context));
      if (!parsed.ok) {
        return parsed.response;
      }
      const decided = await rejectBriefPlan(storeDeps(transaction), {
        ...parsed.input,
        reason: body.reason,
      });
      return resultResponse(
        request,
        map(decided, ({ brief, ticketKeys }) => ({
          brief: briefBody(brief, ticketKeys),
          ticket_ids: [],
        })),
        {
          status: 200,
          headers: decided.ok ? { [eventSeqHeader]: String(decided.value.eventSeq) } : {},
        },
      );
    },
  });
}
