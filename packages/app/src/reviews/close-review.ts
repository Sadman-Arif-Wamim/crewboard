// Closing a ticket's open review when the ticket leaves review without a decision. Its own module,
// because blocking a ticket closes its review too, and the pipeline's moves must not depend on the
// rest of the review use cases.
import { closeReview } from '@crewboard/domain';
import type { Clock, TicketId } from '@crewboard/kernel';
import type { ReviewStore } from './ports.ts';

/** Closes the ticket's open review, if it has one: the ticket is leaving review without one. */
export async function closeOpenReview(
  deps: { readonly clock: Clock; readonly store: ReviewStore },
  ticketId: TicketId,
  traceId: string,
): Promise<void> {
  const open = await deps.store.lockOpenReview(ticketId);
  if (open === undefined) {
    return;
  }
  const { review, event } = closeReview(open, deps.clock);
  await deps.store.saveClosedReview(review, event, traceId);
}
