import type { TicketKey, TicketTitle } from '@crewboard/domain';
import type { TicketId } from '@crewboard/kernel';

/** What someone who reads about a ticket sees it called. */
export interface TicketName {
  readonly key: TicketKey;
  /** Untrusted text. */
  readonly title: TicketTitle;
}

/** The keys of the tickets that something names by ID, such as an approved brief. */
export type TicketKeys = ReadonlyMap<TicketId, TicketKey>;
