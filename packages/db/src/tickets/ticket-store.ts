import { projectNotFound, type TicketStore } from '@crewboard/app';
import { err, ok } from '@crewboard/kernel';
import type { EventStore } from '../events/event-store.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';

// INSERT ... SELECT from projects, so a project the organization does not have inserts nothing
// rather than failing the foreign key, which would abort the transaction: it must stay usable to
// store the refusal as the idempotent response. org_id is named as well as left to row-level
// security. status is not named: the application role cannot write it, so the row starts as the
// column's default, Draft, which is what the domain decided.
const insertSql = `
INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at)
SELECT $3, p.org_id, p.id, $4, $5, $6, $7 FROM projects AS p WHERE p.org_id = $1 AND p.id = $2
RETURNING id`;

/**
 * The Postgres `TicketStore`, inside `transaction`: the transaction of the write route that also
 * stores the request's idempotency record.
 */
export function ticketStoreIn(transaction: OrgTransaction, eventStore: EventStore): TicketStore {
  const runner = queryRunnerOf(transaction);
  return {
    create: async ({ ticket, events }, traceId) => {
      const [event, ...others] = events;
      if (event?.type !== 'TicketCreated' || others.length > 0) {
        throw new Error('A new ticket records exactly one TicketCreated event.');
      }
      const inserted = await runner.query(insertSql, [
        transaction.orgId,
        ticket.projectId,
        ticket.id,
        ticket.title,
        ticket.description,
        ticket.lane,
        new Date(ticket.createdAtEpochMs),
      ]);
      if (inserted.rows.length === 0) {
        return err(projectNotFound);
      }
      const appended = await eventStore.append(transaction, {
        type: 'ticket.created',
        version: event.version,
        actor: { kind: 'user', userId: event.payload.createdBy },
        traceId,
        payload: {
          org_id: transaction.orgId,
          project_id: event.payload.projectId,
          ticket_id: event.payload.ticketId,
          created_by: event.payload.createdBy,
        },
      });
      if (!appended.ok) {
        throw new Error(appended.error.message);
      }
      return ok({ eventSeq: appended.value.seq });
    },
  };
}
