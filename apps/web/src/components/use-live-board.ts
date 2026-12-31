import { useQueryClient } from '@tanstack/react-query';
import { useRouteContext, useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { isSignedOutError, meQueryKey, type MeResult, type Ticket } from '../api.ts';
import { statusLooks, ticketsQuery, ticketsQueryKey } from '../board.ts';
import {
  describeMoves,
  movesBetween,
  withTickets,
  type Move,
  type TicketsSnapshot,
} from '../live-board.ts';
import { connectEventSource, followFeed } from '../live-feed.ts';
import { ticketHistoryQuery, ticketQuery } from '../ticket-detail.ts';

function setTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  return () => {
    clearTimeout(timer);
  };
}

/**
 * Keeps a project's board current from the live feed while it is read, and answers what the
 * board's polite live region says about cards that moved. Only cards that `isShown` picks are named:
 * the board's filter hides the others.
 */
export function useLiveBoard(
  organizationId: string,
  projectId: string,
  tickets: { readonly status: 'pending' | 'error' | 'success'; readonly error: unknown },
  isShown: (ticket: Ticket) => boolean,
): string {
  const { api } = useRouteContext({ from: '__root__' });
  const queryClient = useQueryClient();
  const router = useRouter();
  const [announcement, setAnnouncement] = useState('');
  const isRead = tickets.status === 'success';
  // Read when cards move, so that changing the filter does not open the feed again.
  const shown = useRef(isShown);
  useEffect(() => {
    shown.current = isShown;
  }, [isShown]);

  // A session that ended goes to sign-in, through the route that already sends people there and
  // brings them back, never to "Try again".
  const signedOut = isSignedOutError(tickets.error);
  useEffect(() => {
    if (signedOut) {
      queryClient.setQueryData<MeResult>(meQueryKey, { kind: 'signed-out' });
      void router.invalidate();
    }
  }, [signedOut, queryClient, router]);

  useEffect(() => {
    const key = ticketsQueryKey(organizationId, projectId);
    const snapshot = isRead ? queryClient.getQueryData<TicketsSnapshot>(key) : undefined;
    if (snapshot === undefined) {
      return undefined;
    }
    const announce = (moves: readonly Move[]) => {
      const words = describeMoves(moves, (status) => statusLooks[status].name);
      if (words !== undefined) {
        setAnnouncement(words);
      }
    };
    const feed = followFeed({
      organizationId,
      projectId,
      afterSeq: snapshot.seq,
      connect: connectEventSource,
      nowEpochMs: () => Date.now(),
      setTimer,
      random: Math.random,
      readTickets: async (ticketIds) => {
        const reads = await Promise.all(
          ticketIds.map(async (id) => ({
            id,
            ticket: await api.ticket(organizationId, projectId, id),
          })),
        );
        const before = queryClient.getQueryData<TicketsSnapshot>(key);
        if (before === undefined) {
          return;
        }
        const after = withTickets(before, reads);
        queryClient.setQueryData<TicketsSnapshot>(key, after);
        announce(movesBetween(before.tickets, after.tickets.filter(shown.current)));
        // An open panel shows the ticket and its history: keep them current too.
        for (const read of reads) {
          queryClient.setQueryData(
            ticketQuery(api, organizationId, projectId, read.id).queryKey,
            read.ticket,
          );
          void queryClient.invalidateQueries({
            queryKey: ticketHistoryQuery(api, organizationId, projectId, read.id).queryKey,
          });
        }
      },
      readBoard: async () => {
        const before = queryClient.getQueryData<TicketsSnapshot>(key);
        // Through the query, so a failure shows on the board as any failed read does, and a
        // session that ended goes to sign-in (above).
        await queryClient.query({ ...ticketsQuery(api, organizationId, projectId), staleTime: 0 });
        // `query` answers what `select` picks; the cache holds the whole snapshot.
        const after = queryClient.getQueryData<TicketsSnapshot>(key);
        if (after === undefined) {
          throw new Error('The board was read, yet its tickets are not in the cache.');
        }
        if (before !== undefined) {
          announce(movesBetween(before.tickets, after.tickets.filter(shown.current)));
        }
        return after.seq;
      },
    });
    return () => {
      feed.stop();
    };
  }, [organizationId, projectId, isRead, api, queryClient]);

  return announcement;
}
