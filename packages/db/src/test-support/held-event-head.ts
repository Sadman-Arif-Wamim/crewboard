import { createTicket } from '@crewboard/domain';
import type { Clock, IdGenerator, OrgId, ProjectId, UserId } from '@crewboard/kernel';
import type { EventStore } from '../events/event-store.ts';
import { ticketStoreIn } from '../tickets/ticket-store.ts';
import { queryRunnerOf, withOrgTransaction } from '../transaction.ts';
import type { TestPostgres } from './postgres.ts';

const waitMs = 5_000;

/** Waits until a statement in the test's database waits for a lock. */
async function untilSomethingWaits(postgres: TestPostgres): Promise<void> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const waiting = await postgres.owner.query(
      `SELECT pid FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (waiting.rows.length > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Nothing waited for a lock, so the test shows nothing.');
}

/**
 * Runs `change`, which records an event, while a transaction that creates a ticket holds the head of
 * the organization's event log. The ticket is inserted once `change` waits for the head: its foreign
 * keys then need a lock on the organization's row, which `change` must not keep from it. Postgres ends
 * one of the two with a deadlock if it does. The organization needs an event already, or it has no
 * head to hold.
 */
export async function whileATicketWriteHoldsTheHead<T>(
  postgres: TestPostgres,
  deps: { readonly clock: Clock; readonly ids: IdGenerator; readonly eventStore: EventStore },
  where: { readonly orgId: OrgId; readonly projectId: ProjectId; readonly userId: UserId },
  change: () => Promise<T>,
): Promise<T> {
  const { orgId, projectId, userId } = where;
  const ticket = createTicket(deps, {
    ...{ projectId, createdBy: userId, title: 'Add a health endpoint', description: '' },
    lane: 'backend',
  });
  if (!ticket.ok) {
    throw new Error('Expected a valid ticket.');
  }
  const changed = await withOrgTransaction(
    postgres.app,
    orgId,
    async (transaction) => {
      const head = await queryRunnerOf(transaction).query(
        'SELECT last_seq FROM org_event_heads WHERE org_id = $1 FOR UPDATE',
        [orgId],
      );
      if (head.rows.length !== 1) {
        throw new Error('The organization has no event yet, so no head to hold.');
      }
      const running = change();
      // Awaited below; this keeps a failure before then from ending the test run.
      running.catch(() => undefined);
      await untilSomethingWaits(postgres);
      await ticketStoreIn(transaction, deps.eventStore).create(
        ticket.value,
        { blockers: [], labels: [] },
        '4bf92f3577b34da6a3ce929d0e0e4736',
      );
      return { running };
    },
    { signal: AbortSignal.timeout(10_000) },
  );
  return changed.running;
}
