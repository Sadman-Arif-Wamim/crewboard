import {
  passkeyAlreadyRegistered,
  type InviteReader,
  type InviteStore,
  type JoinGateway,
  type JoinStore,
  type OpenInvite,
} from '@crewboard/app';
import {
  inviteTokenTaken,
  type Invite,
  type InviteState,
  type InviteTokenHash,
  type MembershipRole,
} from '@crewboard/domain';
import {
  err,
  InviteId,
  ok,
  OrgId,
  UserId,
  type CancellationSignal,
  type Result,
} from '@crewboard/kernel';
import { withAbortSignal } from '../abort-signal.ts';
import type { EventStore } from '../events/event-store.ts';
import { dateField, integerField, nullableStringField } from '../rows.ts';
import {
  queryRunnerOf,
  withInviteTransaction,
  withOrgTransaction,
  type OrgTransaction,
  type TransactionPool,
} from '../transaction.ts';
import { insertAccount, storedEvent } from './identity-store.ts';
import { appendAs, lockOrganization, saveRevokedInvites } from './organization-changes.ts';
import { displayNameField, idField, organizationNameField, roleField } from './rows.ts';

// org_id is named in every statement as well as left to row-level security, except in the one that
// finds an invite by its token, before any organization is known.

/** Of an organization's invites, those that let someone join at $2. */
const openSql = `org_id = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2`;
export const openInvitesSql = `SELECT id, created_by, created_at, expires_at FROM invites
WHERE ${openSql} ORDER BY expires_at, id`;
const inviteSql = `SELECT id, org_id, created_by, created_at, expires_at, used_by, revoked_by
FROM invites WHERE org_id = $1`;
const roleSql = 'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2';

/** The invite of the token the transaction is for, with what its link shows. */
export const findInviteSql = `SELECT invite.org_id, invite.expires_at, invite.used_by, invite.revoked_by,
  organization.name, inviter.display_name
FROM invites AS invite
JOIN organizations AS organization ON organization.id = invite.org_id
JOIN users AS inviter ON inviter.id = invite.created_by
WHERE invite.token_hash = $1`;

function stateOf(row: unknown): InviteState {
  if (nullableStringField(row, 'revoked_by') !== null) {
    return { kind: 'revoked' };
  }
  return nullableStringField(row, 'used_by') === null
    ? { kind: 'unused' }
    : { kind: 'used', usedBy: idField(UserId, row, 'used_by') };
}

function openInviteFrom(row: unknown): OpenInvite {
  return {
    id: idField(InviteId, row, 'id'),
    createdBy: idField(UserId, row, 'created_by'),
    createdAtEpochMs: dateField(row, 'created_at').getTime(),
    expiresAtEpochMs: dateField(row, 'expires_at').getTime(),
  };
}

function inviteFrom(row: unknown): Invite {
  return { ...openInviteFrom(row), orgId: idField(OrgId, row, 'org_id'), state: stateOf(row) };
}

/** Reads an organization's open invites, in a transaction of its own. */
export function createInviteReader(deps: {
  readonly pool: TransactionPool;
  /** The longest a read may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}): InviteReader {
  const timeoutMs = deps.timeoutMs ?? 5_000;
  return {
    openInvites: (orgId, nowEpochMs, signal) =>
      withAbortSignal(signal, (caller) =>
        withOrgTransaction(
          deps.pool,
          orgId,
          async (transaction) => {
            const values = [orgId, new Date(nowEpochMs)];
            const found = await queryRunnerOf(transaction).query(openInvitesSql, values);
            return found.rows.map(openInviteFrom);
          },
          { signal: AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)]), access: 'snapshot' },
        ),
      ),
  };
}

function roleFrom(rows: readonly unknown[]): MembershipRole | undefined {
  const [row] = rows;
  return row === undefined ? undefined : roleField(row, 'role');
}

/**
 * The Postgres `InviteStore`, inside `transaction`: the transaction of the write route that also
 * stores the request's idempotency record.
 */
export function inviteStoreIn(transaction: OrgTransaction, eventStore: EventStore): InviteStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;
  return {
    lock: async (actorId, nowEpochMs) => {
      await lockOrganization(runner, orgId);
      const role = await runner.query(roleSql, [orgId, actorId]);
      const open = await runner.query(
        `SELECT count(*)::integer AS open FROM invites WHERE ${openSql}`,
        [orgId, new Date(nowEpochMs)],
      );
      return { actorRole: roleFrom(role.rows), openInvites: integerField(open.rows[0], 'open') };
    },

    find: async (inviteId) => {
      const found = await runner.query(`${inviteSql} AND id = $2`, [orgId, inviteId]);
      const [row] = found.rows;
      return row === undefined ? undefined : inviteFrom(row);
    },

    create: async ({ invite, event }, tokenHash, traceId) => {
      const created = await runner.query(
        `INSERT INTO invites (id, org_id, token_hash, created_by, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (token_hash) DO NOTHING
         RETURNING id`,
        [
          ...[invite.id, orgId, Buffer.from(tokenHash), invite.createdBy],
          ...[new Date(invite.createdAtEpochMs), new Date(invite.expiresAtEpochMs)],
        ],
      );
      if (created.rows.length !== 1) {
        return err(inviteTokenTaken);
      }
      return ok(
        await appendAs(transaction, eventStore, invite.createdBy, {
          ...{ type: 'invite.created', version: event.version, traceId },
          payload: { org_id: orgId, invite_id: invite.id, created_by: invite.createdBy },
        }),
      );
    },

    revoke: async (events, traceId) => {
      const last = await saveRevokedInvites(transaction, eventStore, events, traceId);
      return last ?? { eventSeq: await eventStore.lastSeq(transaction) };
    },
  };
}

/** Joining, inside a transaction of the organization that invited. */
function joinStoreIn(transaction: OrgTransaction, eventStore: EventStore): JoinStore {
  const runner = queryRunnerOf(transaction);
  const { orgId } = transaction;
  return {
    lock: async (tokenHash, userId) => {
      await lockOrganization(runner, orgId);
      const found = await runner.query(`${inviteSql} AND token_hash = $2`, [
        orgId,
        Buffer.from(tokenHash),
      ]);
      const [row] = found.rows;
      const invite = row === undefined ? undefined : inviteFrom(row);
      const inviter = await runner.query(roleSql, [orgId, invite?.createdBy ?? null]);
      const own = await runner.query(roleSql, [orgId, userId]);
      return { invite, inviterRole: roleFrom(inviter.rows), role: roleFrom(own.rows) };
    },

    createAccount: async (account, started) =>
      (await insertAccount(runner, account, started))
        ? ok(undefined)
        : err(passkeyAlreadyRegistered),

    join: async ({ accepted, added }, traceId) => {
      const { inviteId, acceptedBy } = accepted.payload;
      const used = await runner.query(
        `UPDATE invites SET used_by = $3, used_at = $4
         WHERE org_id = $1 AND id = $2 AND used_at IS NULL AND revoked_at IS NULL
         RETURNING id`,
        [orgId, inviteId, acceptedBy, new Date(accepted.occurredAtEpochMs)],
      );
      if (used.rows.length !== 1) {
        throw new Error('An invite read as open under the lock was not.');
      }
      await runner.query('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
        orgId,
        added.payload.userId,
        added.payload.role,
      ]);
      await appendAs(transaction, eventStore, acceptedBy, {
        ...{ type: 'invite.accepted', version: accepted.version, traceId },
        payload: { org_id: orgId, invite_id: inviteId, accepted_by: acceptedBy },
      });
      await appendAs(transaction, eventStore, acceptedBy, storedEvent(added, traceId, acceptedBy));
    },
  };
}

/** Thrown inside a transaction to roll it back when joining is refused. */
class JoinRefused extends Error {}

/** The Postgres `JoinGateway`. Each operation runs in a transaction of its own. */
export function createJoinGateway(deps: {
  readonly pool: TransactionPool;
  readonly eventStore: EventStore;
  /** The longest one operation may take, even if its caller's signal never aborts. Defaults to 5 seconds. */
  readonly timeoutMs?: number;
}): JoinGateway {
  const timeoutMs = deps.timeoutMs ?? 5_000;
  const within = <T>(signal: CancellationSignal, run: (signal: AbortSignal) => Promise<T>) =>
    withAbortSignal(signal, (caller) =>
      run(AbortSignal.any([caller, AbortSignal.timeout(timeoutMs)])),
    );
  return {
    find: (tokenHash: InviteTokenHash, userId, signal) =>
      within(signal, (abortSignal) =>
        withInviteTransaction(
          deps.pool,
          { tokenHash, userId },
          async (runner) => {
            const found = await runner.query(findInviteSql, [Buffer.from(tokenHash)]);
            const [row] = found.rows;
            return row === undefined
              ? undefined
              : {
                  organization: {
                    id: idField(OrgId, row, 'org_id'),
                    name: organizationNameField(row, 'name'),
                  },
                  invitedBy: displayNameField(row, 'display_name'),
                  invite: {
                    expiresAtEpochMs: dateField(row, 'expires_at').getTime(),
                    state: stateOf(row),
                  },
                };
          },
          { signal: abortSignal },
        ),
      ),

    join: async <T, E>(
      orgId: OrgId,
      work: (store: JoinStore) => Promise<Result<T, E>>,
      signal: CancellationSignal,
    ): Promise<Result<T, E>> => {
      const refused: { result?: Result<T, E> } = {};
      try {
        return await within(signal, (abortSignal) =>
          withOrgTransaction(
            deps.pool,
            orgId,
            async (transaction) => {
              const result = await work(joinStoreIn(transaction, deps.eventStore));
              if (!result.ok) {
                refused.result = result;
                throw new JoinRefused();
              }
              return result;
            },
            { signal: abortSignal },
          ),
        );
      } catch (error) {
        if (error instanceof JoinRefused && refused.result !== undefined) {
          return refused.result;
        }
        throw error;
      }
    },
  };
}
