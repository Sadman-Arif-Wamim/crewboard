// A person's decision, for end-to-end tests over Postgres: made through the use case the server's
// review routes call, so its event reaches the workflow only through the outbox (ADR 0036).
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { decideTicketReview, type Tracer } from '@crewboard/app';
import {
  reviewStoreIn,
  withOrgTransaction,
  type EventStore,
  type TransactionPool,
} from '@crewboard/db';
import type { CommitId } from '@crewboard/domain';
import type { Clock, OrgId, ProjectId, TicketId, UserId } from '@crewboard/kernel';

/** How long a test waits for its pipeline to open the review. */
const waitMs = 20_000;

/**
 * Waits until the ticket's pipeline opens a review, then approves `commit` in it as `userId`, as
 * the server's approve route does.
 */
export async function approveOpenReview(
  deps: {
    readonly pool: TransactionPool;
    readonly eventStore: EventStore;
    readonly clock: Clock;
    readonly tracer: Tracer;
  },
  ticket: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly ticketId: TicketId;
    readonly userId: UserId;
  },
  commit: CommitId,
): Promise<void> {
  const { orgId, projectId, ticketId, userId } = ticket;
  // A new trace, as the server's currentTraceId makes one when no span is active.
  const traceId = randomBytes(16).toString('hex');
  const deadline = Date.now() + waitMs;
  for (;;) {
    const decided = await withOrgTransaction(
      deps.pool,
      orgId,
      async (transaction) => {
        const store = reviewStoreIn(transaction, deps.eventStore);
        const open = await store.lockOpenReview(ticketId);
        return open === undefined
          ? undefined
          : decideTicketReview(
              { clock: deps.clock, store, tracer: deps.tracer },
              {
                ...{ projectId, ticketId, reviewId: open.id, commit },
                ...{ verdict: { kind: 'approved' }, decidedBy: userId, traceId },
              },
            );
      },
      { signal: AbortSignal.timeout(waitMs) },
    );
    if (decided !== undefined) {
      if (!decided.ok) {
        throw new Error(`The approval was refused: ${decided.error.code}.`);
      }
      return;
    }
    if (Date.now() > deadline) {
      throw new Error('The pipeline opened no review in time.');
    }
    await sleep(100);
  }
}
