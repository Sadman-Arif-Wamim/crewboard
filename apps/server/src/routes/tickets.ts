import { createTicket, type TicketStore, type Tracer } from '@crewboard/app';
import type { OrgTransaction } from '@crewboard/db';
import { lanes, maxNameLength, maxTicketDescriptionLength } from '@crewboard/domain';
import { map, ProjectId, type Clock, type IdGenerator } from '@crewboard/kernel';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resultResponse, writeRoute, type WriteDeps } from '../http/idempotency.ts';
import { signedInUserOf } from '../http/request-context.ts';
import { eventSeqHeader } from './projects.ts';
import { ticketBody, ticketSchema } from './ticket-body.ts';

/** What the ticket routes need from the composition root. */
export interface TicketDeps {
  /** Tickets inside a write route's transaction, which also records its idempotency key. */
  readonly ticketStoreIn: (transaction: OrgTransaction) => TicketStore;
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

/** Registers the endpoints for a project's tickets. */
export function registerTicketRoutes(app: FastifyInstance, deps: TicketRouteDeps): void {
  writeRoute(app, deps.writeDeps, {
    method: 'POST',
    url: '/v1/orgs/:org_id/projects/:project_id/tickets',
    organization: 'path',
    summary: 'Creates a draft ticket in one of the organization’s projects',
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
      201: ticketSchema.describe(
        'Created, as a draft. Crewboard-Event-Seq holds the seq of its ticket.created event.',
      ),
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
        map(created, ({ ticket }) => ticketBody(ticket)),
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
}
