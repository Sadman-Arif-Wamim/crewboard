import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import type { EventActor, ReadEvent } from '@crewboard/db';
import { assertNever, type OrgId } from '@crewboard/kernel';
import type { FeedSubscriber } from './hub.ts';

/** The most events one read takes, and so the most one client has waiting in its socket. */
export const feedBatchSize = 100;

/** The organization's event log, read under its row-level security. */
export interface FeedEvents {
  /** Up to `limit` events after `afterSeq`, in order, upcast to their latest versions. */
  read(
    orgId: OrgId,
    afterSeq: number,
    limit: number,
    signal: AbortSignal,
  ): Promise<readonly ReadEvent[]>;
  /** The sequence number of the organization's latest event, or 0 if it has none. */
  lastSeq(orgId: OrgId, signal: AbortSignal): Promise<number>;
}

export interface FeedLog {
  info(details: Record<string, unknown>, message: string): void;
  error(details: Record<string, unknown>, message: string): void;
}

export interface EventStreamDeps {
  readonly events: FeedEvents;
  /**
   * Whether the client may still see the organization's events: its session still signs in a
   * member. Asked before every batch is sent; rejects only on an infrastructure fault.
   */
  readonly isAuthorized: (signal: AbortSignal) => Promise<boolean>;
  /** The longest one read or authorization check may take. */
  readonly ioTimeoutMs: number;
  /** The request's logger, so every line carries its request ID. */
  readonly log: FeedLog;
}

export interface EventStreamOptions {
  readonly orgId: OrgId;
  /** The stream sends events after this sequence number. */
  readonly afterSeq: number;
  /** The response, hijacked from Fastify: the stream writes it, and ends it. */
  readonly response: ServerResponse;
  /** Aborts when the client goes away. */
  readonly signal: AbortSignal;
  /** Called once when the stream ends, for any reason. */
  readonly onClose: () => void;
}

/** Headers that keep proxies from buffering or caching the stream (ADR 0023). */
export const eventStreamHeaders = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-store',
  'x-accel-buffering': 'no',
} as const;

type CloseReason = 'client disconnected' | 'access ended' | 'server closing' | 'read failed';

type StreamState =
  | { readonly kind: 'idle' }
  /** `again`: a wake arrived during the read, so the stream reads once more when it ends. */
  | { readonly kind: 'reading'; readonly again: boolean }
  | { readonly kind: 'closed' };

function actorJson(actor: EventActor) {
  switch (actor.kind) {
    case 'user':
      return { kind: 'user', user_id: actor.userId };
    case 'system':
      return { kind: 'system', component: actor.component };
    default:
      return assertNever(actor);
  }
}

/**
 * One server-sent event: its ID is the event's `seq`, so a browser resumes with it, and its data
 * is the envelope of ADR 0010. `JSON.stringify` escapes line breaks, so the data is one line.
 */
export function eventFrame(orgId: OrgId, event: ReadEvent): string {
  const envelope = {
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
  return `id: ${String(event.seq)}\ndata: ${JSON.stringify(envelope)}\n\n`;
}

/**
 * Starts a live feed on a hijacked response and returns it as a hub subscriber. Each wake reads
 * the events after the last one sent, checks the client is still authorized, and sends them; a
 * wake during a read makes it read again, so no notification is lost and at most one read runs.
 * The next batch is read only once the previous one has drained to the socket.
 */
export function startEventStream(
  deps: EventStreamDeps,
  options: EventStreamOptions,
): FeedSubscriber {
  const { orgId, response } = options;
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
  const ioSignal = (): AbortSignal =>
    AbortSignal.any([lifetime, AbortSignal.timeout(deps.ioTimeoutMs)]);

  function close(reason: CloseReason): void {
    if (isClosed()) {
      return;
    }
    stream.state = { kind: 'closed' };
    stopping.abort();
    options.onClose();
    if (!response.writableEnded) {
      response.end();
    }
    deps.log.info({ reason, last_seq: stream.afterSeq }, 'live feed closed');
  }

  /** Sends every event after the last one sent; returns false once the stream has closed. */
  async function sendAll(): Promise<boolean> {
    for (;;) {
      const batch = await deps.events.read(orgId, stream.afterSeq, feedBatchSize, ioSignal());
      const last = batch.at(-1);
      if (isClosed() || last === undefined) {
        return !isClosed();
      }
      if (!(await deps.isAuthorized(ioSignal()))) {
        close('access ended');
        return false;
      }
      if (isClosed()) {
        return false;
      }
      for (const event of batch) {
        response.write(eventFrame(orgId, event));
      }
      stream.afterSeq = last.seq;
      if (response.writableNeedDrain) {
        await once(response, 'drain', { signal: lifetime });
      }
      if (batch.length < feedBatchSize) {
        return true;
      }
    }
  }

  async function catchUp(): Promise<void> {
    for (;;) {
      stream.state = { kind: 'reading', again: false };
      if (!(await sendAll())) {
        return;
      }
      const state = stateNow();
      if (state.kind !== 'reading') {
        return;
      }
      if (!state.again) {
        stream.state = { kind: 'idle' };
        return;
      }
    }
  }

  response.writeHead(200, eventStreamHeaders);
  response.flushHeaders();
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
      const state = stream.state;
      switch (state.kind) {
        case 'closed':
          return;
        case 'reading':
          stream.state = { kind: 'reading', again: true };
          return;
        case 'idle':
          catchUp().catch((error: unknown) => {
            // An abort after close() is the stream ending, not a failure.
            if (!isClosed()) {
              deps.log.error({ err: error }, 'the live feed could not read events');
              close('read failed');
            }
          });
          return;
        default:
          assertNever(state);
      }
    },
    close: () => {
      close('server closing');
    },
  };
}
