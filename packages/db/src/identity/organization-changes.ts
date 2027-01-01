// What every change of an organization's people shares: its lock, its events, and the invites it
// revokes (ADRs 0059 and 0060).
import type { InviteRevoked } from '@crewboard/domain';
import type { OrgId, UserId } from '@crewboard/kernel';
import type { EventStore, NewEvent } from '../events/event-store.ts';
import { queryRunnerOf, type OrgTransaction, type QueryRunner } from '../transaction.ts';

/**
 * Every change of the organization's members or invites takes this row's lock first and the event
 * log's head last, so they run one after another. NO KEY, because whoever holds the head may be
 * inserting a row that refers to the organization: a plain FOR UPDATE would keep that out, and the
 * two would wait for each other for ever.
 *
 * What the change depends on is read in later statements: at READ COMMITTED each sees what was
 * committed before it began, so it sees the change the lock may have waited for.
 */
export async function lockOrganization(runner: QueryRunner, orgId: OrgId): Promise<void> {
  await runner.query('SELECT id FROM organizations WHERE id = $1 FOR NO KEY UPDATE', [orgId]);
}

/** Appends an event that a person caused; answers its seq. */
export async function appendAs(
  transaction: OrgTransaction,
  eventStore: EventStore,
  actor: UserId,
  event: Pick<NewEvent, 'type' | 'version' | 'payload' | 'traceId'>,
): Promise<{ readonly eventSeq: number }> {
  const appended = await eventStore.append(transaction, {
    ...event,
    actor: { kind: 'user', userId: actor },
  });
  if (!appended.ok) {
    throw new Error(appended.error.message);
  }
  return { eventSeq: appended.value.seq };
}

/** Stores that invites read under the lock are revoked, then appends their events. */
export async function saveRevokedInvites(
  transaction: OrgTransaction,
  eventStore: EventStore,
  events: readonly InviteRevoked[],
  traceId: string,
): Promise<{ readonly eventSeq: number } | undefined> {
  const [first] = events;
  if (first === undefined) {
    return undefined;
  }
  // One change revokes them, so one person and one moment.
  const { revokedBy } = first.payload;
  const revoked = await queryRunnerOf(transaction).query(
    `UPDATE invites SET revoked_by = $3, revoked_at = $4
     WHERE org_id = $1 AND id = ANY($2::uuid[]) AND used_at IS NULL AND revoked_at IS NULL
     RETURNING id`,
    [
      transaction.orgId,
      events.map(({ payload }) => payload.inviteId),
      revokedBy,
      new Date(first.occurredAtEpochMs),
    ],
  );
  if (revoked.rows.length !== events.length) {
    throw new Error('An invite read as open under the lock was not.');
  }
  let last: { readonly eventSeq: number } | undefined;
  for (const { version, payload } of events) {
    last = await appendAs(transaction, eventStore, revokedBy, {
      ...{ type: 'invite.revoked', version, traceId },
      payload: {
        org_id: payload.orgId,
        invite_id: payload.inviteId,
        revoked_by: payload.revokedBy,
      },
    });
  }
  return last;
}
