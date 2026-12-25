import { projectKeyTaken, type ProjectStore } from '@crewboard/app';
import { err, ok } from '@crewboard/kernel';
import type { EventStore } from '../events/event-store.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';
import { originColumns, originValues } from './starting-point-column.ts';

/**
 * The Postgres `ProjectStore`, inside `transaction`: the transaction of the write route that also
 * stores the request's idempotency record.
 */
export function projectStoreIn(transaction: OrgTransaction, eventStore: EventStore): ProjectStore {
  const runner = queryRunnerOf(transaction);
  return {
    create: async ({ project, event }, traceId) => {
      // ON CONFLICT rather than catching the unique violation: an error would abort the
      // transaction, which must stay usable to store the refusal as the idempotent response. A
      // concurrent create of the same key waits here for the other to commit or roll back.
      const inserted = await runner.query(
        `INSERT INTO projects (id, org_id, key, name, created_at, ${originColumns})
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (org_id, key) DO NOTHING
         RETURNING id`,
        [
          project.id,
          project.orgId,
          project.key,
          project.name,
          new Date(project.createdAtEpochMs),
          ...originValues(project.startingPoint),
        ],
      );
      if (inserted.rows.length === 0) {
        return err(projectKeyTaken);
      }
      const appended = await eventStore.append(transaction, {
        type: 'project.created',
        version: event.version,
        actor: { kind: 'user', userId: event.payload.createdBy },
        traceId,
        payload: {
          org_id: event.payload.orgId,
          project_id: event.payload.projectId,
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
