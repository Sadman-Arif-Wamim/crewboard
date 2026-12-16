import type { paths } from '@crewboard/sdk';

// The board follows the organization's live feed (ADR 0023) to keep one project's tickets
// current. Events hold IDs only (ADR 0009), so an event never says what changed: it says which
// ticket to read again. This module decides when to read what; the caller does the reading.

/** A disconnection longer than this is caught up by reading the board again, not by resuming. */
export const longGapMs = 60_000;

/** A batch naming more tickets than this reads the board once instead of each ticket. */
export const maxTicketReads = 20;

/** The first wait before trying a refused feed again; it doubles each time, up to the maximum. */
export const refusedRetryBaseMs = 1_000;
export const refusedRetryMaxMs = 60_000;

const feedPath = '/v1/orgs/{org_id}/events/stream' satisfies keyof paths;

/** The feed's URL, starting after `afterSeq`, the position the board was read at. */
export function feedUrl(organizationId: string, afterSeq: number): string {
  const path = feedPath.replace('{org_id}', encodeURIComponent(organizationId));
  return `${path}?after=${String(afterSeq)}`;
}

/**
 * A `Crewboard-Event-Seq` header as a number, or undefined if it is missing or not a whole number
 * written in digits only, as the server sends it.
 */
export function parseEventSeq(header: string | null): number | undefined {
  if (header === null || !/^(0|[1-9][0-9]*)$/.test(header)) {
    return undefined;
  }
  const seq = Number(header);
  return Number.isSafeInteger(seq) ? seq : undefined;
}

/** What the board needs from one event: its position, and the ticket it is about, if any. */
export interface FeedEvent {
  readonly seq: number;
  readonly ticket: { readonly projectId: string; readonly ticketId: string } | undefined;
}

/** An event's `data`, the envelope as JSON, or undefined if it is not one. */
export function parseFeedEvent(data: string): FeedEvent | undefined {
  let envelope: unknown;
  try {
    envelope = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (typeof envelope !== 'object' || envelope === null) {
    return undefined;
  }
  const { seq, payload } = envelope as { seq?: unknown; payload?: unknown };
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
    return undefined;
  }
  if (typeof payload !== 'object' || payload === null) {
    return undefined;
  }
  // Payloads are snake case as stored; every ticket event names both its project and ticket.
  const { project_id: projectId, ticket_id: ticketId } = payload as {
    project_id?: unknown;
    ticket_id?: unknown;
  };
  return {
    seq,
    ticket:
      typeof projectId === 'string' && typeof ticketId === 'string'
        ? { projectId, ticketId }
        : undefined,
  };
}

/** What a connection reports. `closedForGood` means the browser will not reconnect by itself. */
export interface FeedHandlers {
  readonly onOpen: () => void;
  readonly onMessage: (data: string) => void;
  readonly onError: (closedForGood: boolean) => void;
}

export type ConnectFeed = (url: string, handlers: FeedHandlers) => { readonly close: () => void };

/**
 * Opens the feed with the browser's `EventSource`. After a dropped connection it reconnects to
 * the same URL by itself and sends `Last-Event-ID`, so the stream resumes after the last event
 * it delivered. A refused request (401, 403, 400) closes it for good.
 */
export const connectEventSource: ConnectFeed = (url, handlers) => {
  const source = new EventSource(url);
  source.addEventListener('open', () => {
    handlers.onOpen();
  });
  source.addEventListener('message', (event) => {
    handlers.onMessage(typeof event.data === 'string' ? event.data : '');
  });
  source.addEventListener('error', () => {
    handlers.onError(source.readyState === EventSource.CLOSED);
  });
  return {
    close: () => {
      source.close();
    },
  };
};

export interface FollowFeedOptions {
  readonly organizationId: string;
  readonly projectId: string;
  /** The `Crewboard-Event-Seq` the board was read at. */
  readonly afterSeq: number;
  readonly connect: ConnectFeed;
  readonly nowEpochMs: () => number;
  /** Calls `callback` after `delayMs`; the function it returns cancels that. */
  readonly setTimer: (callback: () => void, delayMs: number) => () => void;
  /** A number in [0, 1), for jitter. */
  readonly random: () => number;
  /** Reads these tickets again and applies them. Rejects if any read failed. */
  readonly readTickets: (ticketIds: readonly string[]) => Promise<void>;
  /**
   * Reads the whole board again, applies it and answers the seq it was read at. Rejects if it
   * could not, after showing why: the feed then stops until the board is read again.
   */
  readonly readBoard: () => Promise<number>;
}

/**
 * Follows the feed for one project's board until `stop`. Reads run one at a time, each starting
 * after the last one finished, so each reads a snapshot no older than the one before and the
 * board never goes back in time.
 */
export function followFeed(options: FollowFeedOptions): { readonly stop: () => void } {
  let connection: { readonly close: () => void } | undefined;
  let stopped = false;
  /** When the connection dropped, if it has not come back since. */
  let disconnectedAt: number | undefined;
  let refusals = 0;
  let cancelRetry: (() => void) | undefined;
  /** Tickets named by events since the last read started. */
  const pending = new Set<string>();
  let reads: Promise<void> = Promise.resolve();
  let readQueued = false;
  let resyncQueued = false;

  function enqueue(read: () => Promise<void>): void {
    reads = reads.then(read);
  }

  function disconnect(): void {
    connection?.close();
    connection = undefined;
  }

  function open(afterSeq: number): void {
    disconnectedAt = undefined;
    connection = options.connect(feedUrl(options.organizationId, afterSeq), {
      onOpen,
      onMessage,
      onError,
    });
  }

  function onOpen(): void {
    refusals = 0;
    const gapMs = disconnectedAt === undefined ? 0 : options.nowEpochMs() - disconnectedAt;
    disconnectedAt = undefined;
    if (gapMs > longGapMs) {
      resync();
    }
  }

  function onMessage(data: string): void {
    const event = parseFeedEvent(data);
    if (event === undefined) {
      // Not an event this board can read: its position is unknown, so start again from a read.
      resync();
      return;
    }
    if (event.ticket?.projectId !== options.projectId) {
      return;
    }
    pending.add(event.ticket.ticketId);
    if (!readQueued) {
      readQueued = true;
      enqueue(readPending);
    }
  }

  function onError(closedForGood: boolean): void {
    disconnectedAt ??= options.nowEpochMs();
    if (!closedForGood) {
      return;
    }
    disconnect();
    const ceilingMs = Math.min(refusedRetryMaxMs, refusedRetryBaseMs * 2 ** refusals);
    refusals += 1;
    // Half jitter: never sooner than half the ceiling, so a refusing server is not hammered.
    const delayMs = ceilingMs / 2 + (options.random() * ceilingMs) / 2;
    cancelRetry = options.setTimer(() => {
      cancelRetry = undefined;
      resync();
    }, delayMs);
  }

  async function readPending(): Promise<void> {
    readQueued = false;
    if (stopped || pending.size === 0) {
      return;
    }
    if (pending.size > maxTicketReads) {
      await readBoardAgain();
      return;
    }
    const ticketIds = [...pending];
    pending.clear();
    try {
      await options.readTickets(ticketIds);
    } catch {
      // The board can't tell which reads applied; reading it all again settles that.
      await readBoardAgain();
    }
  }

  /** Stops the stream now, then reads the board again and reopens after it. */
  function resync(): void {
    disconnect();
    pending.clear();
    if (!resyncQueued) {
      resyncQueued = true;
      enqueue(readBoardAgain);
    }
  }

  async function readBoardAgain(): Promise<void> {
    resyncQueued = false;
    disconnect();
    pending.clear();
    if (stopped) {
      return;
    }
    let seq: number;
    try {
      seq = await options.readBoard();
    } catch {
      // readBoard has already shown why; the board starts a new feed once it is read again.
      stop();
      return;
    }
    // `stop` may have run while the board was read.
    if (isRunning()) {
      open(seq);
    }
  }

  /** Read through a call, since `stop` can change it while a read is awaited. */
  function isRunning(): boolean {
    return !stopped;
  }

  function stop(): void {
    stopped = true;
    cancelRetry?.();
    cancelRetry = undefined;
    disconnect();
    pending.clear();
  }

  open(options.afterSeq);
  return { stop };
}
