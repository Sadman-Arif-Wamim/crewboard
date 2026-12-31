import { projectNotFound, ticketNotFound, type LabelStore } from '@crewboard/app';
import { labelKey } from '@crewboard/domain';
import { err, ok } from '@crewboard/kernel';
import type { EventStore } from '../events/event-store.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';
import { lockProjectRow } from './blocker-store.ts';
import { projectLabelsOf, putLabelOn } from './label-rows.ts';
import { appendTicketEdited } from './ticket-edited-event.ts';
import { linkedTicketIn } from './linked-ticket.ts';

// Every statement runs while its transaction holds the project's lock, and names the organization as
// well as leaving it to row-level security.

const unlabelTicketSql = `DELETE FROM ticket_labels
WHERE org_id = $1 AND project_id = $2 AND ticket_id = $3 AND label_key = $4
RETURNING ticket_id`;

const dropUnusedLabelSql = `DELETE FROM project_labels AS l
WHERE l.org_id = $1 AND l.project_id = $2 AND l.key = $3 AND NOT EXISTS (
  SELECT FROM ticket_labels AS t
  WHERE t.org_id = l.org_id AND t.project_id = l.project_id AND t.label_key = l.key
)`;

/** The Postgres `LabelStore`, inside `transaction`: the transaction of the write route. */
export function labelStoreIn(transaction: OrgTransaction, eventStore: EventStore): LabelStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;
  return {
    lockLabels: async (projectId, ticketId) => {
      if (!(await lockProjectRow(runner, orgId, projectId))) {
        return err(projectNotFound);
      }
      const ticket = await linkedTicketIn(runner, orgId, projectId, ticketId);
      return ticket === undefined
        ? err(ticketNotFound)
        : ok({ ticket, project: await projectLabelsOf(runner, orgId, projectId) });
    },
    add: async (label, event, traceId) => {
      const { ticketId: id, projectId } = event.payload;
      await putLabelOn(runner, orgId, { id, projectId }, label);
      return appendTicketEdited(transaction, eventStore, event, traceId);
    },
    remove: async (label, event, traceId) => {
      const { ticketId, projectId } = event.payload;
      const key = labelKey(label);
      const removed = await runner.query(unlabelTicketSql, [orgId, projectId, ticketId, key]);
      if (removed.rows.length !== 1) {
        throw new Error('The label to remove was read under the project lock, yet is gone.');
      }
      await runner.query(dropUnusedLabelSql, [orgId, projectId, key]);
      return appendTicketEdited(transaction, eventStore, event, traceId);
    },
    latestEventSeq: () => eventStore.lastSeq(transaction),
  };
}
