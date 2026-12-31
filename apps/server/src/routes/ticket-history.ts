import { defaultPageSize, maxPageSize, readTicketHistory, type HistoryEvent } from '@crewboard/app';
import { ok, ProjectId, TicketId } from '@crewboard/kernel';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { eventEnvelope } from '../feed/stream.ts';
import { pathRouteOrganizationHeader } from '../http/idempotency.ts';
import { problemResponse, sendProblem, sendResult, serverProblem } from '../http/problems.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import { parseSeqCursor, seqCursor } from './id-cursor.ts';
import { eventSeqHeader } from './projects.ts';
import type { TicketRouteDeps } from './tickets.ts';

const actorSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('user'), user_id: z.string() }).describe('A person, by ID.'),
    z
      .object({ kind: z.literal('system'), component: z.string() })
      .describe('A part of crewboard acting on its own, such as `scheduler`.'),
    z
      .object({ kind: z.literal('runner'), runner_id: z.string() })
      .describe('A paired runner, by ID.'),
    z
      .object({ kind: z.literal('agent'), run_id: z.string() })
      .describe('The agent of a run, by the run’s ID.'),
  ])
  .describe('Who caused the event, by ID only.');

/**
 * An event as the live feed sends it too: the envelope of ADR 0010, upcast to its latest version. The
 * feed leaves out the events this release does not know, and a history marks them (ADR 0059).
 */
const eventSchema = z.object({
  id: z.string(),
  org_id: z.string(),
  seq: z.number().int().describe('Its position in the organization’s event log.'),
  type: z.string().describe('The stored type name, such as `ticket.created`.'),
  version: z.number().int().describe('Always the latest version of its type, if it is known.'),
  is_known: z
    .literal(false)
    .optional()
    .describe(
      'Sent for an event a newer release recorded in a form this server does not know, and left out for every other. Its payload is then empty: say only that something happened.',
    ),
  occurred_at: z.string().describe('When it was recorded. UTC, ISO 8601.'),
  actor: actorSchema,
  trace_id: z.string().describe('The W3C trace ID of the request that caused it.'),
  payload: z
    .record(z.string(), z.unknown())
    .describe('The type’s fields, in snake case. IDs only, never names or personal data.'),
});

/**
 * An event's payload as an object. Every catalogue schema is an object (ADR 0010), so anything
 * else is a fault in the stored log, not an outcome.
 */
function payloadObject(event: HistoryEvent): Record<string, unknown> {
  const { payload } = event;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error(`Stored event ${String(event.seq)} has a payload that is not an object.`);
  }
  return Object.fromEntries(Object.entries(payload));
}

/** Registers the endpoint for a ticket's history. */
export function registerTicketHistoryRoutes(app: FastifyInstance, deps: TicketRouteDeps): void {
  const readDeps = { reader: deps.ticketHistoryReader, tracer: deps.tracer };

  app.withTypeProvider<ZodTypeProvider>().get(
    '/v1/orgs/:org_id/projects/:project_id/tickets/:ticket_id/events',
    {
      schema: {
        summary: 'Lists a ticket’s history, newest first, a page at a time',
        description:
          'The events whose stored ticket_id is the ticket, as the live feed sends them. Crewboard-Event-Seq holds the seq of the organization’s latest event when the page was read: open the live feed with ?after= set to it to miss nothing.',
        tags: ['tickets'],
        params: z.object({ org_id: z.string(), project_id: z.string(), ticket_id: z.string() }),
        headers: z.looseObject({ 'crewboard-org-id': pathRouteOrganizationHeader }),
        querystring: z.object({
          limit: z.coerce
            .number()
            .int()
            .min(1)
            .max(maxPageSize)
            .default(defaultPageSize)
            .describe('How many events the page holds at most.'),
          cursor: z
            .string()
            .max(200)
            .optional()
            .describe(
              'The next_cursor of the previous page, unchanged. Leave it out for the newest events.',
            ),
        }),
        response: {
          200: z
            .object({
              items: z.array(eventSchema).describe('Newest first.'),
              next_cursor: z
                .string()
                .nullable()
                .describe('Where the next, older page starts; null on the last page.'),
            })
            .describe('A page of the ticket’s history.'),
          400: problemResponse(
            'An ID, the limit or the cursor is invalid, or Crewboard-Org-Id names another organization',
          ),
          401: problemResponse('The request does not say who sent it'),
          403: problemResponse('The caller is not a member of the organization'),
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
      const { cursor, limit } = request.query;
      const beforeSeq = cursor === undefined ? ok(undefined) : parseSeqCursor(cursor);
      if (!beforeSeq.ok) {
        return sendProblem(reply, serverProblem(request, 'InvalidCursor', beforeSeq.error.message));
      }
      const orgId = context.value.orgId;
      const page = await readTicketHistory(
        readDeps,
        {
          orgId,
          projectId: projectId.value,
          ticketId: ticketId.value,
          beforeSeq: beforeSeq.value,
          limit,
        },
        signal,
      );
      if (!page.ok) {
        return sendResult(request, reply, page);
      }
      reply.header(eventSeqHeader, String(page.value.eventSeq));
      const { events, nextBeforeSeq } = page.value;
      return {
        items: events.map((event) => ({
          ...eventEnvelope(orgId, event),
          ...(event.isUnknown === true ? { is_known: false as const } : {}),
          payload: payloadObject(event),
        })),
        next_cursor: nextBeforeSeq === undefined ? null : seqCursor(nextBeforeSeq),
      };
    },
  );
}
