import { describe, expect, expectTypeOf, it } from 'vitest';
import document from '../openapi.json' with { type: 'json' };
import { ticketStatuses, type TicketStatus } from './ticket-statuses.ts';

describe('ticketStatuses', () => {
  it('lists every state of the Ticket component, in the same order', () => {
    // Safe: the Ticket component is a oneOf of objects whose status is a single-value enum.
    const states = document.components.schemas.Ticket.oneOf as unknown as readonly {
      properties: { status: { enum: readonly string[] } };
    }[];
    expect(ticketStatuses).toEqual(states.map((state) => state.properties.status.enum[0]));
  });

  it('has the type of every state the API can send, and no other', () => {
    expectTypeOf<(typeof ticketStatuses)[number]>().toEqualTypeOf<TicketStatus>();
  });

  it('names each state once', () => {
    expect(new Set(ticketStatuses).size).toBe(ticketStatuses.length);
  });
});
