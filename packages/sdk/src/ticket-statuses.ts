import type { components } from './generated/schema.ts';

/** The name of a ticket state, as the API sends it. */
export type TicketStatus = components['schemas']['Ticket']['status'];

/**
 * Every ticket state, in the order the domain declares them, which is the order the board
 * shows its columns in. Its tests check it against the OpenAPI document, and the server's
 * tests check the document against the domain.
 */
export const ticketStatuses = [
  'draft',
  'ready',
  'in_progress',
  'in_qa',
  'in_review',
  'done',
  'blocked',
] as const satisfies readonly TicketStatus[];
