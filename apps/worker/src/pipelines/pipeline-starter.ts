// Starts a ticket's pipeline when the ticket becomes ready (ADR 0034).
import { startableTickets, type ReadinessChange, type Tracer } from '@crewboard/app';
import { readinessReaderIn, type OutboxConsumer } from '@crewboard/db';
import { eventCatalogue } from '@crewboard/domain';
import type { ProjectId } from '@crewboard/kernel';
import type { Client } from '@temporalio/client';
import type { ticketPipeline } from '../workflows/ticket-pipeline.ts';

/**
 * Whose readiness an event can have changed; undefined for an event that makes no ticket ready.
 * `ticket.done` comes after the ticket's merge, so its dependents start from a `main` that holds it.
 */
function readinessChange(event: {
  readonly type: string;
  readonly payload: unknown;
}): { readonly projectId: ProjectId; readonly change: ReadinessChange } | undefined {
  switch (event.type) {
    case 'ticket.marked_ready':
    case 'ticket.unblocked':
    case 'ticket.blocker_removed':
    case 'ticket.done': {
      // Delivery has already upcast and checked the payload; this gives it its type.
      const payload = eventCatalogue[event.type].checkLatest(event.payload);
      if (!payload.ok) {
        throw new Error(payload.error.message);
      }
      const { project_id: projectId, ticket_id: ticketId } = payload.value;
      const kind = event.type === 'ticket.done' ? 'dependents' : 'ticket';
      return { projectId, change: { kind, ticketId } };
    }
    default:
      return undefined;
  }
}

/**
 * The outbox consumer that starts the pipeline of each ticket an event made ready. The workflow ID is
 * the ticket ID, so a ticket never has two pipelines at once: a redelivery joins the one that runs
 * (`USE_EXISTING`). A closed one does not stop the ticket from starting again (`ALLOW_DUPLICATE`),
 * as it must after it was blocked; a redelivery then finds the ticket no longer ready.
 */
export function pipelineStarter(deps: {
  readonly client: Client;
  readonly taskQueue: string;
  readonly tracer: Tracer;
}): OutboxConsumer {
  const { client, taskQueue, tracer } = deps;
  return {
    name: 'pipeline-starter',
    consume: async (transaction, event, signal) => {
      const changed = readinessChange(event);
      if (changed === undefined) {
        return;
      }
      const ticketIds = await startableTickets(
        { reader: readinessReaderIn(transaction), tracer },
        changed,
      );
      const { orgId } = transaction;
      for (const ticketId of ticketIds) {
        await client.withAbortSignal(signal, () =>
          client.workflow.start<typeof ticketPipeline>('ticketPipeline', {
            taskQueue,
            workflowId: ticketId,
            workflowIdConflictPolicy: 'USE_EXISTING',
            workflowIdReusePolicy: 'ALLOW_DUPLICATE',
            args: [{ orgId, projectId: changed.projectId, ticketId, traceId: event.traceId }],
          }),
        );
      }
    },
  };
}
