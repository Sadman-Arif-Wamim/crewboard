// Tells a ticket's pipeline that a person decided on its review (ADR 0036). The decision and its
// event commit together in the server's request, which has no Temporal connection; the outbox
// delivers the event at least once, so no crash between the commit and the signal loses it.
import type { OutboxConsumer } from '@crewboard/db';
import { eventCatalogue } from '@crewboard/domain';
import { WorkflowNotFoundError, type Client } from '@temporalio/client';
import { reviewDecidedSignal, type ReviewDecision } from '../workflows/ticket-pipeline.ts';

/** The decision an event records, and the ticket whose pipeline waits for it. */
function decisionOf(event: {
  readonly type: string;
  readonly payload: unknown;
}): { readonly ticketId: string; readonly decision: ReviewDecision } | undefined {
  if (event.type !== 'ticket.review_decided') {
    return undefined;
  }
  // Delivery has already upcast and checked the payload; this gives it its type.
  const payload = eventCatalogue[event.type].checkLatest(event.payload);
  if (!payload.ok) {
    throw new Error(payload.error.message);
  }
  const { ticket_id: ticketId, review_id: reviewId, decision, decided_by } = payload.value;
  return { ticketId, decision: { reviewId, decision, reviewerId: decided_by } };
}

/**
 * Signals the decision an event records to the pipeline of its ticket, whose workflow ID is the
 * ticket ID (ADR 0034); does nothing for any other event. The signal carries IDs only, never the
 * person's comment. Idempotent: the workflow takes a review's decision once, and ignores a decision
 * on a review it is not waiting for. A pipeline that has ended has nothing left to decide, so it
 * counts as done. Any other error is thrown.
 */
export async function deliverReviewDecision(
  client: Client,
  event: { readonly type: string; readonly payload: unknown },
  signal: AbortSignal,
): Promise<void> {
  const decided = decisionOf(event);
  if (decided === undefined) {
    return;
  }
  try {
    await client.withAbortSignal(signal, () =>
      client.workflow.getHandle(decided.ticketId).signal(reviewDecidedSignal, decided.decision),
    );
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) {
      return;
    }
    throw error;
  }
}

/** The outbox consumer that tells pipelines of people's decisions; a failure is delivered again. */
export function reviewSignaller(deps: { readonly client: Client }): OutboxConsumer {
  return {
    name: 'review-signaller',
    consume: (_transaction, event, signal) => deliverReviewDecision(deps.client, event, signal),
  };
}
