import { editDraft, markTicketReady, type ChangedTicket } from '@crewboard/app';
import { map, ok, ProjectId, TicketId, type Result } from '@crewboard/kernel';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { resultResponse, writeRoute, type WriteResponse } from '../http/idempotency.ts';
import { serverProblem, type KnownDomainError } from '../http/problems.ts';
import { signedInUserOf } from '../http/request-context.ts';
import { expectedRevisionOf } from '../http/revision-tag.ts';
import { eventSeqHeader } from './projects.ts';
import { ticketBody, ticketSchema } from './ticket-body.ts';
import { blockerIdsOf, ticketFields } from './ticket-fields.ts';
import type { TicketRouteDeps } from './tickets.ts';

const tags = ['tickets'];
const url = '/v1/orgs/:org_id/projects/:project_id/tickets/:ticket_id';
const params = z.object({ org_id: z.string(), project_id: z.string(), ticket_id: z.string() });
const headers = z.object({
  'if-match': z
    .string()
    .optional()
    .describe('The revision the ticket was read with, in double quotes. Required.'),
});

/** The project and the ticket a path names. */
export function ticketPathOf(path: { readonly project_id: string; readonly ticket_id: string }) {
  const projectId = ProjectId.parse(path.project_id);
  if (!projectId.ok) {
    return projectId;
  }
  const ticketId = TicketId.parse(path.ticket_id);
  return ticketId.ok ? ok({ projectId: projectId.value, ticketId: ticketId.value }) : ticketId;
}

/** The answer to a person's change: the ticket after it, or why it was refused. */
export function changedTicketResponse(
  request: FastifyRequest,
  changed: Result<ChangedTicket, KnownDomainError>,
): WriteResponse {
  return resultResponse(
    request,
    map(changed, ({ ticket, blockerIds, labels }) => ticketBody(ticket, { blockerIds, labels })),
    {
      status: 200,
      ...(changed.ok ? { headers: { [eventSeqHeader]: String(changed.value.eventSeq) } } : {}),
    },
  );
}

function ifMatchRequired(request: FastifyRequest): WriteResponse {
  const problem = serverProblem(
    request,
    'IfMatchRequired',
    'Send the revision the ticket was read with as If-Match.',
  );
  return { status: problem.status, body: problem };
}

const seqDescription =
  'Send the revision you read as If-Match, and a new Idempotency-Key for each edit. Crewboard-Event-Seq holds the seq of its last event';

const notFound =
  'The organization has no project with that ID, or the project no such ticket; the detail names the missing ticket';

/** Registers editing a draft and marking it ready (ADR 0058). */
export function registerTicketDraftRoutes(app: FastifyInstance, deps: TicketRouteDeps): void {
  writeRoute(app, deps.writeDeps, {
    method: 'PUT',
    url,
    organization: 'path',
    summary: 'Replaces a draft’s text and what it waits for',
    description: `Only a draft can be edited: agents work from the text of any other ticket. Everything in the body replaces what the draft has, so a blocker left out is removed. Its labels stay. ${seqDescription}, or, when nothing changed, the seq of the organization’s latest event.`,
    tags,
    params,
    headers,
    body: z.object(ticketFields),
    response: { 200: ticketSchema },
    problems: {
      404: notFound,
      409: 'The ticket is not a draft any more, or a blocker already waits for it; the cycle lists them',
      412: 'Someone changed the ticket after it was read. Read it again.',
      422: 'A field is invalid, the ticket would wait for itself, or the Idempotency-Key was already used for a different request',
      428: 'The request has no If-Match header',
    },
    handler: async ({ request, params: path, body, context, transaction }) => {
      const ifMatch = request.headers['if-match'];
      if (ifMatch === undefined) {
        return ifMatchRequired(request);
      }
      const ids = ticketPathOf(path);
      if (!ids.ok) {
        return resultResponse(request, ids, { status: 200 });
      }
      const blockerIds = blockerIdsOf(body.blocker_ids);
      if (!blockerIds.ok) {
        return resultResponse(request, blockerIds, { status: 200 });
      }
      const edited = await editDraft(
        {
          ...{ clock: deps.clock, ids: deps.ids, tracer: deps.tracer },
          store: deps.draftStoreIn(transaction),
        },
        {
          ...ids.value,
          ...{ title: body.title, description: body.description, lane: body.lane },
          acceptanceCriteria: body.acceptance_criteria,
          blockerIds: blockerIds.value,
          expectedRevision: expectedRevisionOf(ifMatch),
          editedBy: signedInUserOf(context),
          traceId: deps.traceId(),
        },
      );
      return changedTicketResponse(request, edited);
    },
  });

  writeRoute(app, deps.writeDeps, {
    method: 'POST',
    url: `${url}/ready`,
    organization: 'path',
    summary: 'Marks a draft ready, so that agents start on it',
    description: `It starts at once, or when the last ticket it waits for is done. From then on its text cannot change. ${seqDescription}, ticket.marked_ready.`,
    tags,
    params,
    headers,
    response: { 200: ticketSchema },
    problems: {
      404: notFound,
      409: 'The ticket is not a draft any more, or the project’s repository is not ready',
      412: 'Someone changed the ticket after it was read. Read it again.',
      422: 'The Idempotency-Key was already used for a different request',
      428: 'The request has no If-Match header',
    },
    handler: async ({ request, params: path, context, transaction }) => {
      const ifMatch = request.headers['if-match'];
      if (ifMatch === undefined) {
        return ifMatchRequired(request);
      }
      const ids = ticketPathOf(path);
      if (!ids.ok) {
        return resultResponse(request, ids, { status: 200 });
      }
      const ready = await markTicketReady(
        {
          ...{ clock: deps.clock, ids: deps.ids, tracer: deps.tracer },
          store: deps.draftStoreIn(transaction),
        },
        {
          ...ids.value,
          expectedRevision: expectedRevisionOf(ifMatch),
          readiedBy: signedInUserOf(context),
          traceId: deps.traceId(),
        },
      );
      return changedTicketResponse(request, ready);
    },
  });
}
