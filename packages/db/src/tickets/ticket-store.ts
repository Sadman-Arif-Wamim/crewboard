import { projectNotFound, type TicketStore } from '@crewboard/app';
import { err, ok } from '@crewboard/kernel';
import type { EventStore } from '../events/event-store.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';
import { blockerWritesIn, lockProjectRow } from './blocker-store.ts';
import { projectLabelsOf, putLabelOn } from './label-rows.ts';
import { knownTicketsOf, ticketKeyFrom } from './ticket-refs.ts';

// INSERT ... SELECT from projects, so a project the organization does not have inserts nothing
// rather than failing the foreign key, which would abort the transaction: it must stay usable to
// store the refusal as the idempotent response. org_id is named as well as left to row-level
// security. status is not named: the application role cannot write it, so the row starts as the
// column's default, Draft, which is what the domain decided. Nor is number: a trigger gives the
// ticket its project's next one, locking the project's row until the transaction ends (ADR 0057).
const insertSql = `
INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at,
  acceptance_criteria)
SELECT $3, p.org_id, p.id, $4, $5, $6, $7, $8 FROM projects AS p WHERE p.org_id = $1 AND p.id = $2
RETURNING number,
  (SELECT own.key FROM projects AS own WHERE own.org_id = $1 AND own.id = $2) AS project_key`;

/**
 * The Postgres `TicketStore`, inside `transaction`: the transaction of the write route that also
 * stores the request's idempotency record.
 */
export function ticketStoreIn(transaction: OrgTransaction, eventStore: EventStore): TicketStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;
  const blockerWrites = blockerWritesIn(transaction, eventStore);
  return {
    lockLinks: async (projectId, ticketIds) => {
      if (!(await lockProjectRow(runner, orgId, projectId))) {
        return err(projectNotFound);
      }
      return ok({
        ticketIds: await knownTicketsOf(runner, orgId, projectId, ticketIds),
        labels: await projectLabelsOf(runner, orgId, projectId),
      });
    },
    create: async ({ ticket, events }, links, traceId) => {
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
        ticket.acceptanceCriteria,
      ]);
      const [row] = inserted.rows;
      if (row === undefined) {
        return err(projectNotFound);
      }
      for (const label of links.labels) {
        await putLabelOn(runner, orgId, ticket, label);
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
      let eventSeq = appended.value.seq;
      for (const blocker of links.blockers) {
        ({ eventSeq } = await blockerWrites.add(blocker, traceId));
      }
      return ok({ key: ticketKeyFrom(row), eventSeq });
    },
  };
}
