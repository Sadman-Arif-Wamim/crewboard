import type {
  FormerMember,
  MemberReader,
  MemberStore,
  OrganizationMember,
  PeoplePage,
} from '@crewboard/app';
import { parseDisplayName, type DisplayName } from '@crewboard/domain';
import { UserId, type CancellationSignal, type OrgId } from '@crewboard/kernel';
import { withAbortSignal } from '../abort-signal.ts';
import type { EventStore, NewEvent } from '../events/event-store.ts';
import { dateField, integerField, nullableStringField, stringField } from '../rows.ts';
import {
  queryRunnerOf,
  withOrgTransaction,
  type OrgTransaction,
  type TransactionPool,
} from '../transaction.ts';
import { roleField } from './rows.ts';

// org_id is named in every statement as well as left to row-level security. `users` is global, so
// its names are only ever read through a membership.

const memberSql = `SELECT member.user_id AS id, person.display_name, member.role, member.created_at
FROM memberships AS member
JOIN users AS person ON person.id = member.user_id
WHERE member.org_id = $1`;
const formerSql = `SELECT user_id AS id, display_name, left_at FROM former_members WHERE org_id = $1`;

// Two statements a list rather than `$2 IS NULL OR id > $2`: each is one range of the table's
// primary key, (org_id, user_id).
/** The first page of members. */
export const membersFirstPageSql = `${memberSql} ORDER BY member.user_id LIMIT $2`;
/** The members after the one in $2. */
export const membersNextPageSql = `${memberSql} AND member.user_id > $2
ORDER BY member.user_id LIMIT $3`;
const formerFirstPageSql = `${formerSql} ORDER BY user_id LIMIT $2`;
const formerNextPageSql = `${formerSql} AND user_id > $2 ORDER BY user_id LIMIT $3`;

/**
 * Every change of the organization's members takes this row's lock first and the event log's head
 * last, so they run one after another. NO KEY, because whoever holds the head may be inserting a row
 * that refers to the organization: a plain FOR UPDATE would keep that out, and the two would wait for
 * each other for ever.
 */
const lockOrganizationSql = 'SELECT id FROM organizations WHERE id = $1 FOR NO KEY UPDATE';

const standingSql = `SELECT
  (SELECT count(*)::integer FROM memberships WHERE org_id = $1 AND role = 'admin') AS admins,
  (SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2) AS actor_role`;

function nameOf(row: unknown): DisplayName {
  const name = parseDisplayName(stringField(row, 'display_name'));
  if (!name.ok) {
    throw new Error(`Stored display_name is invalid: ${name.error.message}`);
  }
  return name.value;
}

function idOf(row: unknown): UserId {
  const id = UserId.parse(stringField(row, 'id'));
  if (!id.ok) {
    throw new Error(`Stored user_id is invalid: ${id.error.message}`);
  }
  return id.value;
}

function memberFrom(row: unknown): OrganizationMember {
  return {
    id: idOf(row),
    displayName: nameOf(row),
    role: roleField(row, 'role'),
    joinedAtEpochMs: dateField(row, 'created_at').getTime(),
  };
}

function formerMemberFrom(row: unknown): FormerMember {
  return {
    id: idOf(row),
    displayName: nameOf(row),
    leftAtEpochMs: dateField(row, 'left_at').getTime(),
  };
}

/** The Postgres `MemberReader`: each page in a read-only transaction of the organization. */
export function createMemberReader(deps: {
  readonly pool: TransactionPool;
  /** The longest one page may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}): MemberReader {
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const readPage = async <Someone>(
    sql: { readonly first: string; readonly next: string },
    from: (row: unknown) => Someone,
    orgId: OrgId,
    { afterId, limit }: PeoplePage,
    signal: CancellationSignal,
  ): Promise<readonly Someone[]> =>
    withAbortSignal(signal, (caller) =>
      withOrgTransaction(
        deps.pool,
        orgId,
        async (transaction) => {
          const runner = queryRunnerOf(transaction);
          const found =
            afterId === undefined
              ? await runner.query(sql.first, [orgId, limit])
              : await runner.query(sql.next, [orgId, afterId, limit]);
          return found.rows.map(from);
        },
        {
          signal: AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]),
          access: 'snapshot',
        },
      ),
    );
  const members = { first: membersFirstPageSql, next: membersNextPageSql };
  const former = { first: formerFirstPageSql, next: formerNextPageSql };
  return {
    members: (orgId, page, signal) => readPage(members, memberFrom, orgId, page, signal),
    formerMembers: (orgId, page, signal) => readPage(former, formerMemberFrom, orgId, page, signal),
  };
}

/**
 * The Postgres `MemberStore`, inside `transaction`: the transaction of the write route that also
 * stores the request's idempotency record.
 */
export function memberStoreIn(transaction: OrgTransaction, eventStore: EventStore): MemberStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;
  const append = async (
    actor: UserId,
    event: Pick<NewEvent, 'type' | 'version' | 'payload' | 'traceId'>,
  ) => {
    const appended = await eventStore.append(transaction, {
      ...event,
      actor: { kind: 'user', userId: actor },
    });
    if (!appended.ok) {
      throw new Error(appended.error.message);
    }
    return { eventSeq: appended.value.seq };
  };

  return {
    lock: async (actorId, userId) => {
      await runner.query(lockOrganizationSql, [orgId]);
      // Statements of their own: at READ COMMITTED each sees what was committed before it began, so
      // these see the change the lock may have waited for.
      const standing = await runner.query(standingSql, [orgId, actorId]);
      const found = await runner.query(`${memberSql} AND member.user_id = $2`, [orgId, userId]);
      const [counts] = standing.rows;
      const [member] = found.rows;
      return {
        actorRole:
          nullableStringField(counts, 'actor_role') === null
            ? undefined
            : roleField(counts, 'actor_role'),
        member: member === undefined ? undefined : memberFrom(member),
        admins: integerField(counts, 'admins'),
      };
    },

    changeRole: async ({ version, payload }, traceId) => {
      const changed = await runner.query(
        'UPDATE memberships SET role = $3 WHERE org_id = $1 AND user_id = $2 RETURNING user_id',
        [orgId, payload.userId, payload.role],
      );
      if (changed.rows.length !== 1) {
        throw new Error('No membership matched the change of one read under the lock.');
      }
      return append(payload.changedBy, {
        type: 'member.role_changed',
        version,
        traceId,
        payload: {
          org_id: orgId,
          user_id: payload.userId,
          role: payload.role,
          changed_by: payload.changedBy,
        },
      });
    },

    remove: async ({ version, occurredAtEpochMs, payload }, traceId) => {
      const removed = await runner.query(
        'DELETE FROM memberships WHERE org_id = $1 AND user_id = $2 RETURNING user_id',
        [orgId, payload.userId],
      );
      if (removed.rows.length !== 1) {
        throw new Error('No membership matched the removal of one read under the lock.');
      }
      await runner.query(
        `INSERT INTO former_members (org_id, user_id, display_name, left_at)
         SELECT $1, id, display_name, $3 FROM users WHERE id = $2`,
        [orgId, payload.userId, new Date(occurredAtEpochMs)],
      );
      return append(payload.removedBy, {
        type: 'member.removed',
        version,
        traceId,
        payload: { org_id: orgId, user_id: payload.userId, removed_by: payload.removedBy },
      });
    },

    latestEventSeq: () => eventStore.lastSeq(transaction),
  };
}
