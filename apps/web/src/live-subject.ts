import {
  backoffMs,
  feedUrl,
  reconnectBaseMs,
  reconnectMaxMs,
  refusedRetryBaseMs,
  refusedRetryMaxMs,
  type ConnectFeed,
} from './live-feed.ts';

// A brief's page and a run's page follow the organization's live feed (ADR 0023) for events about
// their one brief or run, and read it again when one arrives. Events hold IDs only, so an event
// says what to read again, never what changed; nothing is shown until the read answers.

/** What the pages need from one event: its position, and the brief and run it names. */
export interface SubjectEvent {
  readonly seq: number;
  readonly briefId: string | undefined;
  readonly runId: string | undefined;
}

/** An event's `data`, the envelope as JSON, or undefined if it is not one. */
export function parseSubjectEvent(data: string): SubjectEvent | undefined {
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
  // Payloads are snake case as stored: a planner's job events and the plan's events name the
  // brief, and every stage job event names its run.
  const { brief_id: briefId, run_id: runId } = payload as { brief_id?: unknown; run_id?: unknown };
  return {
    seq,
    briefId: typeof briefId === 'string' ? briefId : undefined,
    runId: typeof runId === 'string' ? runId : undefined,
  };
}

export interface FollowSubjectOptions {
  readonly organizationId: string;
  /** The `Crewboard-Event-Seq` the subject was read at. */
  readonly afterSeq: number;
  readonly connect: ConnectFeed;
  readonly setTimer: (callback: () => void, delayMs: number) => () => void;
  readonly random: () => number;
  /** Whether an event is about this page's subject. */
  readonly isAbout: (event: SubjectEvent) => boolean;
  /**
   * Reads the subject again, shows it and answers the seq it was read at. Rejects if it could
   * not, after showing why: following then stops until the page reads it again.
   */
  readonly read: () => Promise<number>;
}

/**
 * Follows the feed until `stop`, reading the subject again for each batch of events about it,
 * one read at a time. A dropped stream is reopened after the last event received; a refused one
 * is reopened after a read, which shows why or goes to sign-in.
 */
export function followSubject(options: FollowSubjectOptions): { readonly stop: () => void } {
  let connection: { readonly close: () => void } | undefined;
  let stopped = false;
  let lastSeq = options.afterSeq;
  let drops = 0;
  let refusals = 0;
  let cancelRetry: (() => void) | undefined;
  let reads: Promise<void> = Promise.resolve();
  let readQueued = false;

  function disconnect(): void {
    cancelRetry?.();
    cancelRetry = undefined;
    connection?.close();
    connection = undefined;
  }

  function wait(delayMs: number, then: () => void): void {
    disconnect();
    cancelRetry = options.setTimer(() => {
      cancelRetry = undefined;
      then();
    }, delayMs);
  }

  function open(): void {
    disconnect();
    connection = options.connect(feedUrl(options.organizationId, lastSeq), {
      onOpen: () => {
        drops = 0;
        refusals = 0;
      },
      onMessage: (data) => {
        const event = parseSubjectEvent(data);
        if (event === undefined) {
          // Its position is unknown: read again, and reopen after that read.
          queueRead(true);
          return;
        }
        lastSeq = Math.max(lastSeq, event.seq);
        if (options.isAbout(event)) {
          queueRead(false);
        }
      },
      onError: (closedForGood) => {
        if (closedForGood) {
          wait(backoffMs(refusals++, refusedRetryBaseMs, refusedRetryMaxMs, options.random), () => {
            queueRead(true);
          });
          return;
        }
        wait(backoffMs(drops++, reconnectBaseMs, reconnectMaxMs, options.random), open);
      },
    });
  }

  /** Reads after the reads already queued; `reopen` restarts the stream from that read. */
  function queueRead(reopen: boolean): void {
    if (reopen) {
      disconnect();
    } else if (readQueued) {
      return;
    }
    readQueued = true;
    reads = reads.then(async () => {
      readQueued = false;
      if (stopped) {
        return;
      }
      let seq: number;
      try {
        seq = await options.read();
      } catch {
        // `read` has already shown why; the page follows again once it is read again.
        stop();
        return;
      }
      if (reopen && isRunning()) {
        lastSeq = Math.max(lastSeq, seq);
        open();
      }
    });
  }

  /** Read through a call, since `stop` can change it while a read is awaited. */
  function isRunning(): boolean {
    return !stopped;
  }

  function stop(): void {
    stopped = true;
    disconnect();
  }

  open();
  return { stop };
}
