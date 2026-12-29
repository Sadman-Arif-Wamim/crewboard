import type { DraftTicket, ReadyTicket } from './ticket.ts';

/** A draft that is not stored yet. Storing it gives it its number in the project, and so its key. */
export type NewDraftTicket = Omit<DraftTicket, 'key'>;

/** A new ticket that is ready from the start, not stored yet and so without a key. */
export type NewReadyTicket = Omit<ReadyTicket, 'key'>;
