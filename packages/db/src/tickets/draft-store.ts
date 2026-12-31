import { projectNotFound, ticketNotFound, type DraftStore } from '@crewboard/app';
import { err, ok } from '@crewboard/kernel';
import type { EventStore } from '../events/event-store.ts';
import { repositoryReadyOf } from '../projects/repository-ready.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';
import { blockerWritesIn, lockProjectRow, projectEdgesOf } from './blocker-store.ts';
import { linkedTicketIn } from './linked-ticket.ts';
import { appendTicketEdited } from './ticket-edited-event.ts';
import { knownTicketsOf } from './ticket-refs.ts';

// Every statement names the organization as well as leaving it to row-level security.

/** A trigger refuses it too unless the ticket is a draft (0040). */
const saveEditSql = `UPDATE tickets
SET title = $4, description = $5, lane = $6, acceptance_criteria = $7, revision = $8
WHERE org_id = $1 AND project_id = $2 AND id = $3 AND status = 'Draft' AND revision = $8 - 1
RETURNING id`;

const saveReadySql = `UPDATE tickets SET status = 'Ready', status_since = $4
WHERE org_id = $1 AND project_id = $2 AND id = $3 AND status = 'Draft' AND revision = $5
RETURNING id`;

const nothingMatched = 'No draft matched the conditional update of a draft locked for it.';

/** The Postgres `DraftStore`, inside `transaction`: the transaction of the write route. */
export function draftStoreIn(transaction: OrgTransaction, eventStore: EventStore): DraftStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;
  const blockerWrites = blockerWritesIn(transaction, eventStore);
  return {
    lockForEdit: async (projectId, ticketId, blockerIds) => {
      if (!(await lockProjectRow(runner, orgId, projectId))) {
        return err(projectNotFound);
      }
      const locked = await linkedTicketIn(runner, orgId, projectId, ticketId, { lock: true });
      if (locked === undefined) {
        return err(ticketNotFound);
      }
      return ok({
        ...locked,
        edges: await projectEdgesOf(runner, orgId, projectId),
        known: await knownTicketsOf(runner, orgId, projectId, blockerIds),
      });
    },

    saveEdit: async ({ ticket, edited, blockersRemoved, blockersAdded }, traceId) => {
      const saved = await runner.query(saveEditSql, [
        ...[orgId, ticket.projectId, ticket.id, ticket.title, ticket.description, ticket.lane],
        ...[ticket.acceptanceCriteria, ticket.revision],
      ]);
      if (saved.rows.length !== 1) {
        throw new Error(nothingMatched);
      }
      let last = await appendTicketEdited(transaction, eventStore, edited, traceId);
      for (const blocker of blockersRemoved) {
        last = await blockerWrites.remove(blocker, traceId);
      }
      for (const blocker of blockersAdded) {
        last = await blockerWrites.add(blocker, traceId);
      }
      return last;
    },

    repositoryReady: (projectId) => repositoryReadyOf(runner, orgId, projectId),

    lockTicket: async (projectId, ticketId) => {
      const locked = await linkedTicketIn(runner, orgId, projectId, ticketId, { lock: true });
      return locked === undefined ? err(ticketNotFound) : ok(locked);
    },

    saveReady: async ({ ticket, events }, readiedBy, traceId) => {
      const [event, ...others] = events;
      if (event?.type !== 'TicketMarkedReady' || others.length > 0) {
        throw new Error('Marking a draft Ready records exactly one TicketMarkedReady event.');
      }
      const saved = await runner.query(saveReadySql, [
        ...[orgId, ticket.projectId, ticket.id, new Date(ticket.readyAtEpochMs), ticket.revision],
      ]);
      if (saved.rows.length !== 1) {
        throw new Error(nothingMatched);
      }
      const appended = await eventStore.append(transaction, {
        ...{ type: 'ticket.marked_ready', version: event.version, traceId },
        actor: { kind: 'user', userId: readiedBy },
        payload: { org_id: orgId, project_id: ticket.projectId, ticket_id: ticket.id },
      });
      if (!appended.ok) {
        throw new Error(appended.error.message);
      }
      return { eventSeq: appended.value.seq };
    },

    latestEventSeq: () => eventStore.lastSeq(transaction),
  };
}
