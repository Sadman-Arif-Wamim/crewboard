import {
  addBlocker,
  removeBlocker,
  type AddBlockerFailure,
  type BlockerDeps,
  type BlockerInput,
  type ChangedBlockers,
} from '@crewboard/app';
import { map, ProjectId, TicketId, type Result } from '@crewboard/kernel';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resultResponse, writeRoute } from '../http/idempotency.ts';
import { signedInUserOf } from '../http/request-context.ts';
import { eventSeqHeader } from './projects.ts';
import { ticketBody, ticketSchema } from './ticket-body.ts';
import type { TicketRouteDeps } from './tickets.ts';

const tags = ['tickets'];

const params = z.object({
  org_id: z.string(),
  project_id: z.string(),
  ticket_id: z.string().describe('The ticket that waits.'),
  blocker_id: z.string().describe('The ticket it waits for, in the same project.'),
});

const seqDescription =
  'Crewboard-Event-Seq holds the seq of its event, or, when nothing changed, the seq of the organization’s latest event.';

interface BlockerRoute {
  readonly method: 'PUT' | 'DELETE';
  readonly summary: string;
  readonly description: string;
  readonly problems: Readonly<Record<number, string>>;
  readonly change: (
    deps: BlockerDeps,
    input: BlockerInput,
  ) => Promise<Result<ChangedBlockers, AddBlockerFailure>>;
}

/** The two changes, each an idempotent write that answers with the ticket after it. */
const changes: readonly BlockerRoute[] = [
  {
    method: 'PUT',
    summary: 'Makes a ticket wait for another ticket of its project',
    description: `Answers 200 with the ticket and everything it now waits for. Adding a blocker it already waits for changes nothing and records no event. ${seqDescription}`,
    problems: {
      404: 'The organization has no project with that ID, or the project no such ticket; the detail names the missing ticket',
      409: 'The ticket would end up waiting for itself through other tickets; the cycle lists them',
      422: 'The ticket and the blocker are the same ticket, or the Idempotency-Key was already used for a different request',
    },
    change: addBlocker,
  },
  {
    method: 'DELETE',
    summary: 'Stops a ticket waiting for another ticket',
    description: `Answers 200 with the ticket and everything it still waits for. Removing a blocker it does not wait for changes nothing and records no event. ${seqDescription}`,
    problems: {
      404: 'The organization has no project with that ID, or the project no such ticket; the detail names the missing ticket',
      422: 'The Idempotency-Key was already used for a different request',
    },
    change: removeBlocker,
  },
];

/** Registers adding and removing a ticket's blockers: the edges of its project's graph. */
export function registerTicketBlockerRoutes(app: FastifyInstance, deps: TicketRouteDeps): void {
  for (const { method, summary, description, problems, change } of changes) {
    writeRoute(app, deps.writeDeps, {
      method,
      url: '/v1/orgs/:org_id/projects/:project_id/tickets/:ticket_id/blockers/:blocker_id',
      organization: 'path',
      summary,
      description,
      tags,
      params,
      response: { 200: ticketSchema },
      problems,
      handler: async ({ request, params: path, context, transaction }) => {
        const projectId = ProjectId.parse(path.project_id);
        if (!projectId.ok) {
          return resultResponse(request, projectId, { status: 200 });
        }
        const ticketId = TicketId.parse(path.ticket_id);
        if (!ticketId.ok) {
          return resultResponse(request, ticketId, { status: 200 });
        }
        const blockerId = TicketId.parse(path.blocker_id);
        if (!blockerId.ok) {
          return resultResponse(request, blockerId, { status: 200 });
        }
        const changed = await change(
          { clock: deps.clock, store: deps.blockerStoreIn(transaction), tracer: deps.tracer },
          {
            projectId: projectId.value,
            ticketId: ticketId.value,
            blockerId: blockerId.value,
            changedBy: signedInUserOf(context),
            traceId: deps.traceId(),
          },
        );
        return resultResponse(
          request,
          map(changed, ({ ticket, blockerIds }) => ticketBody(ticket, blockerIds)),
          {
            status: 200,
            ...(changed.ok
              ? { headers: { [eventSeqHeader]: String(changed.value.eventSeq) } }
              : {}),
          },
        );
      },
    });
  }
}
