import type { QueryClient } from '@tanstack/react-query';
import type { Api, Ticket, TicketPlace } from './api.ts';
import { ticketsQueryKey } from './board.ts';
import { withTickets, type TicketsSnapshot } from './live-board.ts';
import { ticketHistoryQuery, ticketQuery } from './ticket-detail.ts';

/**
 * Shows a ticket as a write answered it, on the board and in its panel, without waiting for the live
 * feed, and reads its history again.
 */
export function showTicket(
  queryClient: QueryClient,
  api: Api,
  { organizationId, projectId }: Omit<TicketPlace, 'ticketId'>,
  ticket: Ticket,
): void {
  queryClient.setQueryData<TicketsSnapshot>(
    ticketsQueryKey(organizationId, projectId),
    (snapshot) =>
      snapshot === undefined ? undefined : withTickets(snapshot, [{ id: ticket.id, ticket }]),
  );
  queryClient.setQueryData(ticketQuery(api, organizationId, projectId, ticket.id).queryKey, ticket);
  void queryClient.invalidateQueries({
    queryKey: ticketHistoryQuery(api, organizationId, projectId, ticket.id).queryKey,
  });
}
