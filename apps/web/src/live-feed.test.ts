import { describe, expect, it } from 'vitest';
import {
  feedUrl,
  followFeed,
  longGapMs,
  maxTicketReads,
  parseEventSeq,
  parseFeedEvent,
  reconnectMaxMs,
  refusedRetryMaxMs,
  type FeedHandlers,
  type FollowFeedOptions,
} from './live-feed.ts';

const organizationId = 'org-1';
const projectId = 'project-1';

function eventData(seq: number, payload: Record<string, unknown>): string {
  return JSON.stringify({ seq, type: 'ticket.created', version: 1, payload });
}

function aboutTicket(seq: number, ticketId: string, project = projectId): string {
  return eventData(seq, { org_id: organizationId, project_id: project, ticket_id: ticketId });
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

/** Lets queued reads run: each read waits on a few promise turns. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) {
    await Promise.resolve();
  }
}

interface FakeConnection {
  readonly url: string;
  readonly handlers: FeedHandlers;
  closed: boolean;
}

/** A feed whose connections, clock, timers and reads the test drives by hand. */
function aFeed(overrides: Partial<FollowFeedOptions> = {}) {
  const connections: FakeConnection[] = [];
  const timers: { delayMs: number; callback: () => void; cancelled: boolean }[] = [];
  const ticketReads: (readonly string[])[] = [];
  let boardReads = 0;
  let boardSeq = 50;
  const clock = { nowMs: 1_000_000 };
  const feed = followFeed({
    organizationId,
    projectId,
    afterSeq: 7,
    connect: (url, handlers) => {
      const connection: FakeConnection = { url, handlers, closed: false };
      connections.push(connection);
      return {
        close: () => {
          connection.closed = true;
        },
      };
    },
    nowEpochMs: () => clock.nowMs,
    setTimer: (callback, delayMs) => {
      const timer = { delayMs, callback, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    random: () => 0.5,
    readTickets: (ticketIds) => {
      ticketReads.push(ticketIds);
      return Promise.resolve();
    },
    readBoard: () => {
      boardReads += 1;
      return Promise.resolve(boardSeq);
    },
    ...overrides,
  });
  const current = () => {
    const connection = connections.at(-1);
    if (connection === undefined) {
      throw new Error('No connection was opened.');
    }
    return connection;
  };
  return {
    feed,
    connections,
    timers,
    ticketReads,
    clock,
    current,
    boardReads: () => boardReads,
    setBoardSeq: (seq: number) => {
      boardSeq = seq;
    },
  };
}

describe('feedUrl', () => {
  it('names the organization and starts after the given seq', () => {
    expect(feedUrl('org 1', 42)).toBe('/v1/orgs/org%201/events/stream?after=42');
  });
});

describe('parseEventSeq', () => {
  it('reads a whole number in digits', () => {
    expect(parseEventSeq('0')).toBe(0);
    expect(parseEventSeq('1234')).toBe(1234);
  });

  it('refuses a missing, signed, padded, fractional or unsafe value', () => {
    for (const header of [null, '', '-1', '+1', '01', '1.5', ' 1', '1e3', '9007199254740993']) {
      expect(parseEventSeq(header), String(header)).toBeUndefined();
    }
  });
});

describe('parseFeedEvent', () => {
  it('reads the seq and the ticket a ticket event is about', () => {
    expect(parseFeedEvent(aboutTicket(9, 'ticket-1'))).toEqual({
      seq: 9,
      ticket: { projectId, ticketId: 'ticket-1' },
    });
  });

  it('reads an event about no ticket', () => {
    expect(parseFeedEvent(eventData(3, { org_id: organizationId }))).toEqual({
      seq: 3,
      ticket: undefined,
    });
  });

  it('refuses data that is not an envelope', () => {
    for (const data of [
      'not json',
      'null',
      '"text"',
      JSON.stringify({ payload: {} }),
      JSON.stringify({ seq: -1, payload: {} }),
      JSON.stringify({ seq: 1.5, payload: {} }),
      JSON.stringify({ seq: '1', payload: {} }),
      JSON.stringify({ seq: 1 }),
      JSON.stringify({ seq: 1, payload: null }),
    ]) {
      expect(parseFeedEvent(data), data).toBeUndefined();
    }
  });
});

describe('followFeed', () => {
  it('opens the feed after the seq the board was read at', () => {
    const { connections } = aFeed();
    expect(connections.map((connection) => connection.url)).toEqual([
      '/v1/orgs/org-1/events/stream?after=7',
    ]);
  });

  it('reads again each ticket of the project that events name, once per batch', async () => {
    const { current, ticketReads } = aFeed();
    current().handlers.onMessage(aboutTicket(8, 'ticket-1'));
    current().handlers.onMessage(aboutTicket(9, 'ticket-2'));
    current().handlers.onMessage(aboutTicket(10, 'ticket-1'));
    await settle();
    expect(ticketReads).toEqual([['ticket-1', 'ticket-2']]);
  });

  it('ignores events about other projects and about no ticket', async () => {
    const { current, ticketReads } = aFeed();
    current().handlers.onMessage(aboutTicket(8, 'ticket-9', 'project-2'));
    current().handlers.onMessage(eventData(9, { org_id: organizationId }));
    await settle();
    expect(ticketReads).toEqual([]);
  });

  it('collects events that arrive during a read into the next one', async () => {
    const first = deferred<undefined>();
    const ticketReads: (readonly string[])[] = [];
    const { current } = aFeed({
      readTickets: async (ticketIds) => {
        ticketReads.push(ticketIds);
        if (ticketReads.length === 1) {
          await first.promise;
        }
      },
    });
    current().handlers.onMessage(aboutTicket(8, 'ticket-1'));
    await settle();
    current().handlers.onMessage(aboutTicket(9, 'ticket-2'));
    current().handlers.onMessage(aboutTicket(10, 'ticket-3'));
    await settle();
    expect(ticketReads).toEqual([['ticket-1']]);
    first.resolve(undefined);
    await settle();
    expect(ticketReads).toEqual([['ticket-1'], ['ticket-2', 'ticket-3']]);
  });

  it('reopens a dropped stream after the last event received, after a backoff', async () => {
    const { current, connections, timers, boardReads } = aFeed();
    current().handlers.onMessage(aboutTicket(8, 'ticket-1'));
    // Events of other projects move the position too: the stream sent them.
    current().handlers.onMessage(aboutTicket(9, 'ticket-9', 'project-2'));
    current().handlers.onError(false);
    expect(current().closed).toBe(true);
    expect(timers.map((timer) => timer.delayMs)).toEqual([750]);
    timers[0]?.callback();
    await settle();
    expect(connections.map((connection) => connection.url)).toEqual([
      '/v1/orgs/org-1/events/stream?after=7',
      '/v1/orgs/org-1/events/stream?after=9',
    ]);
    expect(boardReads()).toBe(0);
  });

  it('reopens where the board was read when no event arrived', () => {
    const { current, connections, timers } = aFeed();
    current().handlers.onError(false);
    timers[0]?.callback();
    expect(connections.at(-1)?.url).toBe('/v1/orgs/org-1/events/stream?after=7');
  });

  it(`doubles the reconnect backoff up to ${String(reconnectMaxMs)} ms, and resets it on open`, () => {
    const { current, timers } = aFeed();
    for (let drop = 0; drop < 7; drop += 1) {
      current().handlers.onError(false);
      timers.at(-1)?.callback();
    }
    expect(timers.map((timer) => timer.delayMs)).toEqual([
      750,
      1_500,
      3_000,
      6_000,
      12_000,
      (reconnectMaxMs * 3) / 4,
      (reconnectMaxMs * 3) / 4,
    ]);
    current().handlers.onOpen();
    current().handlers.onError(false);
    expect(timers.at(-1)?.delayMs).toBe(750);
  });

  it('resumes after a short gap without reading the board', async () => {
    const { current, connections, timers, clock, boardReads } = aFeed();
    current().handlers.onError(false);
    clock.nowMs += longGapMs;
    timers[0]?.callback();
    current().handlers.onOpen();
    await settle();
    expect(connections).toHaveLength(2);
    expect(current().closed).toBe(false);
    expect(boardReads()).toBe(0);
  });

  it('after a long gap, reads the board and reopens after it instead of resuming', async () => {
    const { current, connections, timers, clock, boardReads, setBoardSeq } = aFeed();
    setBoardSeq(80);
    current().handlers.onError(false);
    clock.nowMs += longGapMs + 1;
    timers[0]?.callback();
    current().handlers.onOpen();
    expect(current().closed).toBe(true);
    await settle();
    expect(boardReads()).toBe(1);
    expect(connections.map((connection) => connection.url)).toEqual([
      '/v1/orgs/org-1/events/stream?after=7',
      '/v1/orgs/org-1/events/stream?after=7',
      '/v1/orgs/org-1/events/stream?after=80',
    ]);
  });

  it('measures a gap from the first drop, across failed reconnects', async () => {
    const { current, timers, clock, boardReads } = aFeed();
    current().handlers.onError(false);
    clock.nowMs += longGapMs;
    timers.at(-1)?.callback();
    current().handlers.onError(false);
    clock.nowMs += 1;
    timers.at(-1)?.callback();
    current().handlers.onOpen();
    await settle();
    expect(boardReads()).toBe(1);
  });

  it('cancels a waiting reconnect when the board is read again meanwhile', async () => {
    const { current, connections, timers } = aFeed({
      readTickets: () => Promise.reject(new Error('offline')),
    });
    current().handlers.onMessage(aboutTicket(8, 'ticket-1'));
    current().handlers.onError(false);
    await settle();
    expect(timers[0]?.cancelled).toBe(true);
    expect(connections).toHaveLength(2);
    expect(connections[1]?.url).toBe('/v1/orgs/org-1/events/stream?after=50');
  });
  it(`reads the board instead of more than ${String(maxTicketReads)} tickets at once`, async () => {
    const { current, ticketReads, boardReads, connections } = aFeed();
    for (let ticket = 0; ticket <= maxTicketReads; ticket += 1) {
      current().handlers.onMessage(aboutTicket(8 + ticket, `ticket-${String(ticket)}`));
    }
    await settle();
    expect(ticketReads).toEqual([]);
    expect(boardReads()).toBe(1);
    expect(connections).toHaveLength(2);
    expect(connections[0]?.closed).toBe(true);
  });

  it(`reads ${String(maxTicketReads)} tickets one by one`, async () => {
    const { current, ticketReads, boardReads } = aFeed();
    for (let ticket = 0; ticket < maxTicketReads; ticket += 1) {
      current().handlers.onMessage(aboutTicket(8 + ticket, `ticket-${String(ticket)}`));
    }
    await settle();
    expect(ticketReads[0]).toHaveLength(maxTicketReads);
    expect(boardReads()).toBe(0);
  });

  it('reads the board when a ticket read fails', async () => {
    const { current, boardReads, connections } = aFeed({
      readTickets: () => Promise.reject(new Error('offline')),
    });
    current().handlers.onMessage(aboutTicket(8, 'ticket-1'));
    await settle();
    expect(boardReads()).toBe(1);
    expect(connections).toHaveLength(2);
  });

  it('reads the board when an event cannot be read', async () => {
    const { current, boardReads } = aFeed();
    current().handlers.onMessage('not json');
    expect(current().closed).toBe(true);
    await settle();
    expect(boardReads()).toBe(1);
  });

  it('after a refusal, waits with a doubling backoff, then reads the board again', async () => {
    const { current, timers, boardReads, connections } = aFeed();
    current().handlers.onError(true);
    expect(current().closed).toBe(true);
    expect(timers.map((timer) => timer.delayMs)).toEqual([750]);
    expect(boardReads()).toBe(0);
    timers[0]?.callback();
    await settle();
    expect(boardReads()).toBe(1);
    expect(connections).toHaveLength(2);
    current().handlers.onError(true);
    expect(timers.map((timer) => timer.delayMs)).toEqual([750, 1500]);
  });

  it('caps the backoff, and starts it over once the feed opens', () => {
    const { current, timers } = aFeed();
    for (let refusal = 0; refusal < 10; refusal += 1) {
      current().handlers.onError(true);
      timers.at(-1)?.callback();
    }
    expect(timers.at(-1)?.delayMs).toBe((refusedRetryMaxMs * 3) / 4);
    current().handlers.onOpen();
    current().handlers.onError(true);
    expect(timers.at(-1)?.delayMs).toBe(750);
  });

  // The board's read is what sends a session that ended to sign-in (use-live-board.ts).
  it('after a refusal, reads the board once and, when that fails, retries nothing', async () => {
    let boardReads = 0;
    const { current, connections, timers } = aFeed({
      readBoard: () => {
        boardReads += 1;
        return Promise.reject(new Error('signed out'));
      },
    });
    current().handlers.onError(true);
    expect(boardReads).toBe(0);
    timers[0]?.callback();
    await settle();
    expect(boardReads).toBe(1);
    expect(connections).toHaveLength(1);
    expect(timers).toHaveLength(1);
  });

  it('runs a read already asked for only once', async () => {
    const { current, boardReads, connections } = aFeed();
    current().handlers.onMessage('not json');
    current().handlers.onMessage('not json');
    await settle();
    expect(boardReads()).toBe(1);
    expect(connections).toHaveLength(2);
  });

  it('on stop, closes the connection, cancels a waiting retry and reads nothing more', async () => {
    const { feed, current, timers, ticketReads, boardReads, connections } = aFeed();
    current().handlers.onMessage(aboutTicket(8, 'ticket-1'));
    current().handlers.onError(true);
    feed.stop();
    await settle();
    expect(current().closed).toBe(true);
    expect(timers[0]?.cancelled).toBe(true);
    expect(ticketReads).toEqual([]);
    expect(boardReads()).toBe(0);
    expect(connections).toHaveLength(1);
  });

  it('opens nothing when stopped during a board read', async () => {
    const read = deferred<number>();
    const { feed, current, connections } = aFeed({ readBoard: () => read.promise });
    current().handlers.onMessage('not json');
    await settle();
    feed.stop();
    read.resolve(90);
    await settle();
    expect(connections).toHaveLength(1);
  });
});
