import {
  createTicket,
  defaultPageSize,
  getTicket,
  listTickets,
  maxPageSize,
  type BlockerStore,
  type TicketHistoryReader,
  type TicketReader,
  type TicketStore,
  type Tracer,
} from '@crewboard/app';
import type { OrgTransaction } from '@crewboard/db';
import { lanes, maxNameLength, maxTicketDescriptionLength } from '@crewboard/domain';
import { map, ok, ProjectId, TicketId, type Clock, type IdGenerator } from '@crewboard/kernel';
import type { FastifyInstance } from 'fastify';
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
import { idCursor, parseIdCursor } from './id-cursor.ts';
import type { BriefDeps } from './briefs.ts';
import type { ReviewDeps } from './reviews.ts';
import { eventSeqHeader } from './projects.ts';
import { ticketBody, ticketSchema } from './ticket-body.ts';

/** What the ticket routes need from the composition root, its reviews' routes included. */
export interface TicketDeps extends ReviewDeps, BriefDeps {
  /** Tickets inside a write route's transaction, which also records its idempotency key. */
  readonly ticketStoreIn: (transaction: OrgTransaction) => TicketStore;
  /** A project's blockers inside a write route's transaction, which also records its key. */
  readonly blockerStoreIn: (transaction: OrgTransaction) => BlockerStore;
  /** Tickets read in a snapshot of their own, one per request. */
  readonly ticketReader: TicketReader;
  /** A ticket's history, read in a snapshot of its own, one per request. */
  readonly ticketHistoryReader: TicketHistoryReader;
}

export interface TicketRouteDeps extends TicketDeps {
  readonly writeDeps: WriteDeps;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly tracer: Tracer;
  /** The W3C trace ID of the current request, recorded on the ticket's event. */
  readonly traceId: () => string;
}

const tags = ['tickets'];

/** The problems both reads can answer with, beyond the 4xx and 5xx every route has. */
const readProblems = {
  400: problemResponse(
    'An ID, the limit or the cursor is invalid, or Crewboard-Org-Id names another organization',
  ),
  401: problemResponse('The request does not say who sent it'),
  403: problemResponse('The caller is not a member of the organization'),
};

/** Registers the endpoints for a project's tickets. */
export function registerTicketRoutes(app: FastifyInstance, deps: TicketRouteDeps): void {
  writeRoute(app, deps.writeDeps, {
    method: 'POST',
    url: '/v1/orgs/:org_id/projects/:project_id/tickets',
    organization: 'path',
    summary: 'Creates a draft ticket in one of the organization’s projects',
    description:
      'Answers 201 with the new draft. Crewboard-Event-Seq holds the seq of its ticket.created event.',
    tags,
    params: z.object({ org_id: z.string(), project_id: z.string() }),
    body: z.object({
      // Generous limits: the domain parses each field, and its messages say what is allowed.
      title: z.string().max(maxNameLength * 4),
      description: z
        .string()
        .max(maxTicketDescriptionLength * 4)
        .optional()
        .describe('What the ticket asks for. Leave it out for an empty description.'),
      // Any string, so an unknown lane gets the domain's UnknownLane rather than a schema error.
      lane: z
        .string()
        .max(100)
        .describe(`One of: ${lanes.join(', ')}. QA is not a lane but a stage of every pipeline.`),
    }),
    response: {
      201: ticketSchema,
    },
    problems: {
      404: 'The organization has no project with that ID',
      422: 'The title or the description is invalid, the lane is unknown, or the Idempotency-Key was already used for a different request',
    },
    handler: async ({ request, params, body, context, transaction }) => {
      const projectId = ProjectId.parse(params.project_id);
      if (!projectId.ok) {
        return resultResponse(request, projectId, { status: 201 });
      }
      const created = await createTicket(
        {
          clock: deps.clock,
          ids: deps.ids,
          store: deps.ticketStoreIn(transaction),
          tracer: deps.tracer,
        },
        {
          projectId: projectId.value,
          createdBy: signedInUserOf(context),
          title: body.title,
          description: body.description ?? '',
          lane: body.lane,
          traceId: deps.traceId(),
        },
      );
      return resultResponse(
        request,
        // A new ticket waits for nothing yet.
        map(created, ({ ticket }) => ticketBody(ticket, [])),
        {
          status: 201,
          ...(created.ok
            ? {
                headers: {
                  location: `/v1/orgs/${context.orgId}/projects/${projectId.value}/tickets/${created.value.ticket.id}`,
                  [eventSeqHeader]: String(created.value.eventSeq),
                },
              }
            : {}),
        },
      );
    },
  });

  const reads = app.withTypeProvider<ZodTypeProvider>();
  const readDeps = { reader: deps.ticketReader, tracer: deps.tracer };

  reads.get(
    '/v1/orgs/:org_id/projects/:project_id/tickets',
    {
      schema: {
        summary: 'Lists a project’s tickets, a page at a time',
        description:
          'Crewboard-Event-Seq holds the seq of the organization’s latest event when the page was read: open the live feed with ?after= set to it to miss nothing.',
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
            .describe('How many tickets the page holds at most.'),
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
              items: z.array(ticketSchema).describe('In the order the tickets were created.'),
              next_cursor: z
                .string()
                .nullable()
                .describe('Where the next page starts; null on the last page.'),
            })
            .describe('A page of the project’s tickets.'),
          ...readProblems,
          404: problemResponse('The organization has no project with that ID'),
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
      const afterId = cursor === undefined ? ok(undefined) : parseIdCursor(TicketId, cursor);
      if (!afterId.ok) {
        return sendProblem(reply, serverProblem(request, 'InvalidCursor', afterId.error.message));
      }
      const page = await listTickets(
        readDeps,
        { orgId: context.value.orgId, projectId: projectId.value, afterId: afterId.value, limit },
        signal,
      );
      if (!page.ok) {
        return sendResult(request, reply, page);
      }
      reply.header(eventSeqHeader, String(page.value.eventSeq));
      const { tickets, blockers, waiting, nextAfterId } = page.value;
      return {
        items: tickets.map((ticket) =>
          ticketBody(ticket, blockers.get(ticket.id) ?? [], waiting.get(ticket.id)),
        ),
        next_cursor: nextAfterId === undefined ? null : idCursor(nextAfterId),
      };
    },
  );

  reads.get(
    '/v1/orgs/:org_id/projects/:project_id/tickets/:ticket_id',
    {
      schema: {
        summary: 'Gets one of a project’s tickets',
        description:
          'Answers with the ticket in its current state. Crewboard-Event-Seq holds the seq of the organization’s latest event when it was read: open the live feed with ?after= set to it to miss nothing.',
        tags,
        params: z.object({ org_id: z.string(), project_id: z.string(), ticket_id: z.string() }),
        headers: z.looseObject({ 'crewboard-org-id': pathRouteOrganizationHeader }),
        response: {
          200: ticketSchema,
          ...readProblems,
          404: problemResponse(
            'The organization has no project, or the project no ticket, with that ID',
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
      const projectId = ProjectId.parse(request.params.project_id);
      if (!projectId.ok) {
        return sendResult(request, reply, projectId);
      }
      const ticketId = TicketId.parse(request.params.ticket_id);
      if (!ticketId.ok) {
        return sendResult(request, reply, ticketId);
      }
      const found = await getTicket(
        readDeps,
        { orgId: context.value.orgId, projectId: projectId.value, ticketId: ticketId.value },
        signal,
      );
      if (!found.ok) {
        return sendResult(request, reply, found);
      }
      reply.header(eventSeqHeader, String(found.value.eventSeq));
      const { ticket, blockerIds, waiting } = found.value;
      return ticketBody(ticket, blockerIds, waiting.get(ticket.id));
    },
  );
}
