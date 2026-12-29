import { projectNotFound, type BlockerStore } from '@crewboard/app';
import type { BlockerChange } from '@crewboard/domain';
import { err, ok, type TicketId } from '@crewboard/kernel';
import type { EventStore } from '../events/event-store.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';
import { ticketColumnsOf, ticketFrom, ticketIdField } from './ticket-reader.ts';

// org_id is named in every statement as well as left to row-level security.

/**
 * Takes the project row's lock until the transaction ends. Every blocker change in a project
 * takes it first, so they run one after another, and a write running at READ COMMITTED sees in
 * its next statement every edge committed before it got the lock.
 */
const lockProjectSql = 'SELECT id FROM projects WHERE org_id = $1 AND id = $2 FOR UPDATE';

/** A project's whole dependency graph, read on every change for the cycle check. */
export const projectEdgesSql = `SELECT ticket_id, blocker_id FROM ticket_blockers
WHERE org_id = $1 AND project_id = $2`;

const someTicketsSql = `SELECT ${ticketColumnsOf('tickets')} FROM tickets
WHERE org_id = $1 AND project_id = $2 AND id = ANY($3::uuid[])`;

const insertSql = `INSERT INTO ticket_blockers (org_id, project_id, ticket_id, blocker_id, created_at)
VALUES ($1, $2, $3, $4, $5)`;

const deleteSql = `DELETE FROM ticket_blockers
WHERE org_id = $1 AND project_id = $2 AND ticket_id = $3 AND blocker_id = $4
RETURNING ticket_id`;

/**
 * The Postgres `BlockerStore`, inside `transaction`: the transaction of the write route that also
 * stores the request's idempotency record.
 */
export function blockerStoreIn(transaction: OrgTransaction, eventStore: EventStore): BlockerStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;

  const append = async (
    type: 'ticket.blocker_added' | 'ticket.blocker_removed',
    change: BlockerChange,
    traceId: string,
  ) => {
    const appended = await eventStore.append(transaction, {
      type,
      version: 1,
      actor: { kind: 'user', userId: change.changedBy },
      traceId,
      payload: {
        org_id: orgId,
        project_id: change.projectId,
        ticket_id: change.ticketId,
        blocker_id: change.blockerId,
        changed_by: change.changedBy,
      },
    });
    if (!appended.ok) {
      throw new Error(appended.error.message);
    }
    return { eventSeq: appended.value.seq };
  };

  return {
    lockProject: async (projectId, ticketIds) => {
      const project = await runner.query(lockProjectSql, [orgId, projectId]);
      if (project.rows.length === 0) {
        return err(projectNotFound);
      }
      const edges = new Map<TicketId, Set<TicketId>>();
      for (const row of (await runner.query(projectEdgesSql, [orgId, projectId])).rows) {
        const ticketId = ticketIdField(row, 'ticket_id');
        const blockers = edges.get(ticketId) ?? new Set<TicketId>();
        blockers.add(ticketIdField(row, 'blocker_id'));
        edges.set(ticketId, blockers);
      }
      const found = await runner.query(someTicketsSql, [orgId, projectId, ticketIds]);
      const tickets = new Map(found.rows.map(ticketFrom).map((ticket) => [ticket.id, ticket]));
      return ok({ edges, tickets });
    },
    add: async ({ occurredAtEpochMs, payload }, traceId) => {
      await runner.query(insertSql, [
        orgId,
        payload.projectId,
        payload.ticketId,
        payload.blockerId,
        new Date(occurredAtEpochMs),
      ]);
      return append('ticket.blocker_added', payload, traceId);
    },
    remove: async ({ payload }, traceId) => {
      const deleted = await runner.query(deleteSql, [
        orgId,
        payload.projectId,
        payload.ticketId,
        payload.blockerId,
      ]);
      if (deleted.rows.length !== 1) {
        throw new Error('The blocker to remove was checked under the project lock, yet is gone.');
      }
      return append('ticket.blocker_removed', payload, traceId);
    },
    latestEventSeq: () => eventStore.lastSeq(transaction),
  };
}
