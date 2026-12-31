import type { EventActor, ReadEvent, ReadEventOrUnknown } from '@crewboard/db';
import { assertNever, type OrgId, type Random } from '@crewboard/kernel';
import type { FeedConfig } from '../config.ts';
import type { FeedSubscriber } from './hub.ts';
import type { FeedReadLimiter } from './read-limiter.ts';
import type { FeedTimers } from './timers.ts';

/** The most events one read takes. */
export const feedBatchSize = 100;

/** The organization's event log, read under its row-level security. */
export interface FeedEvents {
  /**
   * Up to `limit` events after `afterSeq`, in order, upcast to their latest versions. Those a newer
   * release wrote in a form this one does not know are marked, so that the feed goes past them.
   */
  read(
    orgId: OrgId,
    afterSeq: number,
    limit: number,
    signal: AbortSignal,
  ): Promise<readonly ReadEventOrUnknown[]>;
  /** The sequence number of the organization's latest event, or 0 if it has none. */
  lastSeq(orgId: OrgId, signal: AbortSignal): Promise<number>;
}

export interface FeedLog {
  info(details: Record<string, unknown>, message: string): void;
  warn(details: Record<string, unknown>, message: string): void;
  error(details: Record<string, unknown>, message: string): void;
}

/** The part of a response a stream uses. A hijacked `ServerResponse` is one. */
export interface FeedResponse {
  writeHead(statusCode: number, headers: Readonly<Record<string, string>>): unknown;
  flushHeaders(): void;
  write(chunk: string): boolean;
  end(): unknown;
  /** Drops the connection and whatever it still buffers. */
  destroy(): unknown;
  readonly writableEnded: boolean;
  /** Bytes written but not yet taken by the operating system. */
  readonly writableLength: number;
  /** A write was refused, and `drain` will follow once the buffer empties. */
  readonly writableNeedDrain: boolean;
  once(event: 'drain', listener: () => void): unknown;
  removeListener(event: 'drain', listener: () => void): unknown;
}

/** What every resumable stream shares: access checks, read slots, limits and timers. */
export interface StreamDeps {
  /**
   * Whether the client may still see what the stream sends: its session still signs in a
   * member. Asked before every batch is sent and on every heartbeat; rejects only on an
   * infrastructure fault.
   */
  readonly isAuthorized: (signal: AbortSignal) => Promise<boolean>;
  /** Shared by every stream on the server; each read and check waits for one of its slots. */
  readonly reads: FeedReadLimiter;
  readonly limits: Pick<FeedConfig, 'heartbeatIntervalMs' | 'maxBufferedBytes' | 'drainTimeoutMs'>;
  /** The longest one read or authorization check may take, once it has a slot. */
  readonly ioTimeoutMs: number;
  readonly timers: FeedTimers;
  /** Spreads streams' heartbeats over the interval. */
  readonly random: Random;
  /** The request's logger, so every line carries its request ID. */
  readonly log: FeedLog;
}

export interface EventStreamDeps extends StreamDeps {
  readonly events: FeedEvents;
}

/**
 * What a stream reads and how it sends it. Items are numbered by a `seq` that only grows, so the
 * stream resumes after the last one it sent.
 */
export interface StreamSource<Item> {
  /** The most items one read takes. */
  readonly batchSize: number;
  /**
   * Up to `batchSize` items after `afterSeq`, in order. `ended` says that nothing will ever follow
   * the last item there is, read in the same snapshot as the items.
   */
  read(
    afterSeq: number,
    signal: AbortSignal,
  ): Promise<{ readonly items: readonly Item[]; readonly ended: boolean }>;
  /**
   * One server-sent event for the item, its ID the item's `seq`; undefined for an item the client
   * is not sent, which the stream still goes past.
   */
  frame(item: Item): string | undefined;
  seqOf(item: Item): number;
  /** The log lines of this kind of stream, which operators alert on. */
  readonly messages: { readonly closed: string; readonly readFailed: string };
}

export interface EventStreamOptions {
  readonly orgId: OrgId;
  /** The stream sends events after this sequence number. */
  readonly afterSeq: number;
  /** The response, hijacked from Fastify: the stream writes it, and ends it. */
  readonly response: FeedResponse;
  /** Aborts when the client goes away. */
  readonly signal: AbortSignal;
  /** Called once when the stream ends, for any reason. */
  readonly onClose: () => void;
}

/** A resumable stream's options: those of the live feed, less the organization. */
export type StreamOptions = Omit<EventStreamOptions, 'orgId'>;

/** Headers that keep proxies from buffering or caching the stream (ADR 0023). */
export const eventStreamHeaders = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-store',
  'x-accel-buffering': 'no',
} as const;

/** A comment line: clients ignore it, and it keeps proxies from closing an idle connection. */
export const heartbeatFrame = ':\n\n';

/** The last frame of a stream whose source ended: everything there will ever be was sent. */
export const doneFrame = 'event: done\ndata: {}\n\n';

type CloseReason =
  | 'client disconnected'
  | 'access ended'
  | 'server closing'
  | 'read failed'
  | 'slow client'
  | 'finished';

/** One pass of reading and sending; a heartbeat's checks access even with nothing to send. */
type Round = 'read' | 'read and check';

type StreamState =
  | { readonly kind: 'idle' }
  /** `next`: what arrived during the round, which runs once it ends. */
  | { readonly kind: 'reading'; readonly next: Round | 'nothing' }
  | { readonly kind: 'closed' };

function actorJson(actor: EventActor) {
  switch (actor.kind) {
    case 'user':
      return { kind: 'user' as const, user_id: actor.userId };
    case 'system':
      return { kind: 'system' as const, component: actor.component };
    case 'runner':
      return { kind: 'runner' as const, runner_id: actor.runnerId };
    case 'agent':
      return { kind: 'agent' as const, run_id: actor.runId };
    default:
      return assertNever(actor);
  }
}

/** An event as the API sends it, in the feed and in a ticket's history: ADR 0010's envelope. */
export function eventEnvelope(orgId: OrgId, event: ReadEvent) {
  return {
    id: event.id,
    org_id: orgId,
    seq: event.seq,
    type: event.type,
    version: event.version,
    occurred_at: event.occurredAt,
    actor: actorJson(event.actor),
    trace_id: event.traceId,
    payload: event.payload,
  };
}

/**
 * One server-sent event: its ID is the event's `seq`, so a browser resumes with it, and its data
 * is the envelope. `JSON.stringify` escapes line breaks, so the data is one line.
 */
export function eventFrame(orgId: OrgId, event: ReadEvent): string {
  return `id: ${String(event.seq)}\ndata: ${JSON.stringify(eventEnvelope(orgId, event))}\n\n`;
}

/** Resolves true once the response drains, or false if `signal` aborts first. */
function drained(response: FeedResponse, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const onDrain = (): void => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    };
    function onAbort(): void {
      response.removeListener('drain', onDrain);
      resolve(false);
    }
    response.once('drain', onDrain);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** The live feed's own log lines (ADR 0023): operators alert on them. */
const feedMessages = {
  closed: 'live feed closed',
  readFailed: 'the live feed could not read events',
};

/** Starts the live feed of an organization's events on a hijacked response (ADR 0023). */
export function startEventStream(
  deps: EventStreamDeps,
  options: EventStreamOptions,
): FeedSubscriber {
  const { orgId } = options;
  return startResumableStream(
    deps,
    {
      batchSize: feedBatchSize,
      read: async (afterSeq, signal) => ({
        items: await deps.events.read(orgId, afterSeq, feedBatchSize, signal),
        // The event log never ends.
        ended: false,
      }),
      // A client could do nothing with an event whose fields nobody here can check (ADR 0059).
      frame: (event) => (event.isUnknown === true ? undefined : eventFrame(orgId, event)),
      seqOf: (event) => event.seq,
      messages: feedMessages,
    },
    options,
  );
}

/**
 * Starts a resumable stream on a hijacked response and returns it as a hub subscriber. Each wake
 * reads the items after the last one sent, checks the client is still authorized, and sends them;
 * a wake during a read makes it read again, so no notification is lost and at most one read runs.
 * A heartbeat sends a comment, checks access even when there is nothing to send, and catches up
 * on any notification that was missed. Once the client holds `maxBufferedBytes` unsent, the
 * stream waits for it to read, and closes it if it does not within `drainTimeoutMs`. Once the
 * source has ended and every item is sent, the stream sends `event: done` and closes.
 */
export function startResumableStream<Item>(
  deps: StreamDeps,
  source: StreamSource<Item>,
  options: StreamOptions,
): FeedSubscriber {
  const { response } = options;
  const { limits } = deps;
  const stopping = new AbortController();
  const lifetime = AbortSignal.any([options.signal, stopping.signal]);
  const stream: { state: StreamState; afterSeq: number } = {
    state: { kind: 'idle' },
    afterSeq: options.afterSeq,
  };
  // Functions, not checks inline: close() and wake() change the state while a read awaits, which
  // narrowing cannot see.
  const stateNow = (): StreamState => stream.state;
  const isClosed = (): boolean => stateNow().kind === 'closed';
  /** Runs one read or check in a limiter slot; its timeout starts once it has the slot. */
  const io = <T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> =>
    deps.reads.run(lifetime, () =>
      work(AbortSignal.any([lifetime, deps.timers.deadline(deps.ioTimeoutMs)])),
    );

  function close(reason: CloseReason): void {
    if (isClosed()) {
      return;
    }
    stream.state = { kind: 'closed' };
    stopHeartbeat();
    stopping.abort();
    options.onClose();
    const details = { reason, last_seq: stream.afterSeq };
    if (reason === 'slow client') {
      // Ending would wait to flush what the client is not reading; destroying frees it now.
      response.destroy();
      deps.log.warn(details, source.messages.closed);
      return;
    }
    if (!response.writableEnded) {
      response.end();
    }
    deps.log.info(details, source.messages.closed);
  }

  /**
   * Once the client holds the cap unsent, waits for it to read; closes it if it does not in
   * time. Node emits `drain` only after refusing a write, which it has by then, because the cap
   * is never below its high-water mark (config.ts). Returns false once the stream has closed.
   */
  async function hasRoom(): Promise<boolean> {
    if (response.writableLength < limits.maxBufferedBytes || !response.writableNeedDrain) {
      return !isClosed();
    }
    const deadline = deps.timers.deadline(limits.drainTimeoutMs);
    if (!(await drained(response, AbortSignal.any([lifetime, deadline]))) && deadline.aborted) {
      close('slow client');
    }
    return !isClosed();
  }

  /** Sends every item after the last one sent; returns false once the stream has closed. */
  async function sendAll(round: Round): Promise<boolean> {
    for (let mustCheck = round === 'read and check'; ; mustCheck = false) {
      const batch = await io((signal) => source.read(stream.afterSeq, signal));
      if (isClosed()) {
        return false;
      }
      if (batch.items.length === 0 && !batch.ended && !mustCheck) {
        return true;
      }
      if (!(await io(deps.isAuthorized))) {
        close('access ended');
        return false;
      }
      for (const item of batch.items) {
        if (isClosed()) {
          return false;
        }
        const frame = source.frame(item);
        if (frame !== undefined) {
          response.write(frame);
        }
        stream.afterSeq = source.seqOf(item);
        if (!(await hasRoom())) {
          return false;
        }
      }
      if (batch.items.length < source.batchSize) {
        if (batch.ended && !isClosed()) {
          response.write(doneFrame);
          close('finished');
        }
        return !isClosed();
      }
    }
  }

  async function run(first: Round): Promise<void> {
    for (let round = first; ;) {
      stream.state = { kind: 'reading', next: 'nothing' };
      if (!(await sendAll(round))) {
        return;
      }
      const state = stateNow();
      if (state.kind !== 'reading') {
        return;
      }
      if (state.next === 'nothing') {
        stream.state = { kind: 'idle' };
        return;
      }
      round = state.next;
    }
  }

  function request(round: Round): void {
    const state = stream.state;
    switch (state.kind) {
      case 'closed':
        return;
      case 'reading':
        // A pending check is kept: a plain wake must not cancel a heartbeat's.
        if (state.next !== 'read and check') {
          stream.state = { kind: 'reading', next: round };
        }
        return;
      case 'idle':
        run(round).catch((error: unknown) => {
          // An abort after close() is the stream ending, not a failure.
          if (!isClosed()) {
            deps.log.error({ err: error }, source.messages.readFailed);
            close('read failed');
          }
        });
        return;
      default:
        assertNever(state);
    }
  }

  function heartbeat(): void {
    if (isClosed()) {
      return;
    }
    // A client that is not reading gets nothing more until it does.
    if (!response.writableNeedDrain) {
      response.write(heartbeatFrame);
    }
    request('read and check');
  }

  response.writeHead(200, eventStreamHeaders);
  response.flushHeaders();
  // Streams that open together, as after a restart, check access at different moments.
  const firstHeartbeatMs = 1 + (deps.random.nextUint32() % limits.heartbeatIntervalMs);
  const stopHeartbeat = deps.timers.every(firstHeartbeatMs, limits.heartbeatIntervalMs, heartbeat);
  options.signal.addEventListener(
    'abort',
    () => {
      close('client disconnected');
    },
    { once: true },
  );
  if (options.signal.aborted) {
    close('client disconnected');
  }

  return {
    wake: () => {
      request('read');
    },
    close: () => {
      close('server closing');
    },
  };
}
