import type { AgentProfileReader, AgentProfileStore } from '@crewboard/app';
import { roleLimitsJson } from '@crewboard/domain';
import { withAbortSignal } from '../abort-signal.ts';
import type { EventStore } from '../events/event-store.ts';
import {
  queryRunnerOf,
  withOrgTransaction,
  type OrgTransaction,
  type TransactionPool,
} from '../transaction.ts';
import { readAgentProfileRow } from './agent-profile-rows.ts';

/** The Postgres `AgentProfileReader`: each read in a read-only transaction of the organization. */
export function createAgentProfileReader(deps: {
  readonly pool: TransactionPool;
  /** The longest one read may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}): AgentProfileReader {
  const timeoutMs = deps.timeoutMs ?? 5_000;
  return {
    read: (orgId, signal) =>
      withAbortSignal(signal, (caller) =>
        withOrgTransaction(
          deps.pool,
          orgId,
          (transaction) => readAgentProfileRow(queryRunnerOf(transaction), orgId),
          {
            signal: AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]),
            access: 'snapshot',
          },
        ),
      ),
  };
}

/** The Postgres `AgentProfileStore`, inside `transaction`: the transaction of the write route. */
export function agentProfileStoreIn(
  transaction: OrgTransaction,
  eventStore: EventStore,
): AgentProfileStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;
  return {
    lock: async () => {
      // The organization's row, since the profile's may not exist yet: it serializes the edits. NO
      // KEY, because `save` then waits for the event log's head, whose holder may be inserting a row
      // that refers to this organization. A plain FOR UPDATE would keep that out: a deadlock.
      await runner.query('SELECT id FROM organizations WHERE id = $1 FOR NO KEY UPDATE', [orgId]);
      return readAgentProfileRow(runner, orgId);
    },

    save: async (event, traceId) => {
      const { profile, updatedBy } = event.payload;
      const { planner, builder, qa } = profile.engines;
      const limits = roleLimitsJson(profile.limits);
      const saved = await runner.query(
        `INSERT INTO agent_profiles AS p
           (org_id, revision, planner, builder, qa, updated_by, updated_at, limits)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (org_id) DO UPDATE SET revision = excluded.revision,
           planner = excluded.planner, builder = excluded.builder, qa = excluded.qa,
           updated_by = excluded.updated_by, updated_at = excluded.updated_at,
           limits = excluded.limits
         WHERE p.revision = excluded.revision - 1
         RETURNING revision`,
        [
          ...[orgId, profile.revision, planner, builder, qa],
          ...[updatedBy, new Date(event.occurredAtEpochMs), JSON.stringify(limits)],
        ],
      );
      if (saved.rows.length !== 1) {
        throw new Error('No agent profile matched the conditional update of one locked for it.');
      }
      const appended = await eventStore.append(transaction, {
        type: 'agent_profile.updated',
        version: event.version,
        actor: { kind: 'user', userId: updatedBy },
        traceId,
        payload: {
          org_id: orgId,
          updated_by: updatedBy,
          revision: profile.revision,
          planner: [...planner],
          builder: [...builder],
          qa: [...qa],
          limits,
        },
      });
      if (!appended.ok) {
        throw new Error(appended.error.message);
      }
      return { eventSeq: appended.value.seq };
    },
  };
}
