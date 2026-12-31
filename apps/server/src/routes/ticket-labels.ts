import { addLabel, removeLabel, type AddLabelFailure, type ChangedTicket } from '@crewboard/app';
import type { LabelDeps, LabelInput } from '@crewboard/app';
import { maxLabelLength, maxLabelsPerProject, maxLabelsPerTicket } from '@crewboard/domain';
import type { Result } from '@crewboard/kernel';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resultResponse, writeRoute } from '../http/idempotency.ts';
import { signedInUserOf } from '../http/request-context.ts';
import { ticketSchema } from './ticket-body.ts';
import { changedTicketResponse, ticketPathOf } from './ticket-drafts.ts';
import { labelField } from './ticket-fields.ts';
import type { TicketRouteDeps } from './tickets.ts';

const params = z.object({
  org_id: z.string(),
  project_id: z.string(),
  ticket_id: z.string(),
  label: labelField.describe(
    `The label’s name, percent-encoded: one line of at most ${String(maxLabelLength)} characters. Case makes no difference.`,
  ),
});

const seqDescription =
  'Possible in any state of the ticket, and without If-Match: agents never see labels. Crewboard-Event-Seq holds the seq of its ticket.edited event, or, when nothing changed, the seq of the organization’s latest event.';

interface LabelRoute {
  readonly method: 'PUT' | 'DELETE';
  readonly summary: string;
  readonly description: string;
  readonly problems: Readonly<Record<number, string>>;
  readonly change: (
    deps: LabelDeps,
    input: LabelInput,
  ) => Promise<Result<ChangedTicket, AddLabelFailure>>;
}

const notFound = 'The organization has no project, or the project no ticket, with that ID';
const invalid =
  'The label is invalid, or the Idempotency-Key was already used for a different request';

/** The two changes, each an idempotent write that answers with the ticket after it. */
const changes: readonly LabelRoute[] = [
  {
    method: 'PUT',
    summary: 'Puts a label on a ticket',
    description: `Makes the label if no ticket of the project has it yet. ${seqDescription}`,
    problems: {
      404: notFound,
      409: `The ticket has ${String(maxLabelsPerTicket)} labels, or the project ${String(maxLabelsPerProject)}`,
      422: invalid,
    },
    change: addLabel,
  },
  {
    method: 'DELETE',
    summary: 'Takes a label off a ticket',
    description: `A label that no ticket has any more is gone. ${seqDescription}`,
    problems: { 404: notFound, 422: invalid },
    change: removeLabel,
  },
];

/** Registers adding and removing one of a ticket's labels (ADR 0058). */
export function registerTicketLabelRoutes(app: FastifyInstance, deps: TicketRouteDeps): void {
  for (const { method, summary, description, problems, change } of changes) {
    writeRoute(app, deps.writeDeps, {
      ...{ method, summary, description, params, problems },
      url: '/v1/orgs/:org_id/projects/:project_id/tickets/:ticket_id/labels/:label',
      organization: 'path',
      tags: ['tickets'],
      response: { 200: ticketSchema },
      handler: async ({ request, params: path, context, transaction }) => {
        const ids = ticketPathOf(path);
        if (!ids.ok) {
          return resultResponse(request, ids, { status: 200 });
        }
        const changed = await change(
          { clock: deps.clock, store: deps.labelStoreIn(transaction), tracer: deps.tracer },
          {
            ...ids.value,
            label: path.label,
            changedBy: signedInUserOf(context),
            traceId: deps.traceId(),
          },
        );
        return changedTicketResponse(request, changed);
      },
    });
  }
}
