import { EventEmitter } from 'node:events';
import type { ReadEvent } from '@crewboard/db';
import { EventId, OrgId, type Random } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { createManualFeedTimers, type ManualFeedTimers } from '../test-support/feed-timers.ts';
import type { FeedSubscriber } from './hub.ts';
import { createReadLimiter } from './read-limiter.ts';
import {
  eventFrame,
  feedBatchSize,
  heartbeatFrame,
  startEventStream,
  type FeedResponse,
} from './stream.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(41));
const orgId = OrgId.generate(ids);
const heartbeatIntervalMs = 15_000;
const drainTimeoutMs = 10_000;
const ioTimeoutMs = 5_000;
/** The fake socket refuses writes past this, as Node's does past its high-water mark. */
const highWaterMarkBytes = 1_000;

/**
 * A response whose client either reads everything at once or, once stalled, reads nothing until
 * told to. It refuses writes past its high-water mark and emits `drain` the way Node does.
 */
class FakeResponse extends EventEmitter implements FeedResponse {
  readonly chunks: string[] = [];
  status: number | undefined;
  writableLength = 0;
  writableNeedDrain = false;
  writableEnded = false;
  destroyed = false;
  stalled = false;

  writeHead(statusCode: number): this {
    this.status = statusCode;
    return this;
  }

  flushHeaders(): void {
    return undefined;
  }

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    if (this.stalled) {
      this.writableLength += Buffer.byteLength(chunk);
      this.writableNeedDrain ||= this.writableLength >= highWaterMarkBytes;
    }
    return !this.writableNeedDrain;
  }

  /** The client reads everything buffered, and keeps reading. */
  readAll(): void {
    this.stalled = false;
    this.writableLength = 0;
    if (this.writableNeedDrain) {
      this.writableNeedDrain = false;
      this.emit('drain');
    }
  }

  end(): this {
    this.writableEnded = true;
    return this;
  }

  destroy(): this {
    this.destroyed = true;
    return this;
  }

  /** The sequence numbers of the events written so far. */
  seqs(): number[] {
    return this.chunks.flatMap((chunk) => {
      const match = /^id: (\d+)\n/.exec(chunk);
      return match === null ? [] : [Number(match[1])];
    });
  }

  heartbeats(): number {
    return this.chunks.filter((chunk) => chunk === heartbeatFrame).length;
  }
}

/** Lets every pending promise callback run. */
async function settle(): Promise<void> {
  for (let n = 0; n < 20; n += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

let timers: ManualFeedTimers;
let events: ReadEvent[];
let authorized: boolean;
let reads: number;
let readsAtOnce: number;
let mostReadsAtOnce: number;
/** While set, reads wait for it to resolve. */
let readGate: Promise<void> | undefined;
let logged: { level: string; details: Record<string, unknown>; message: string }[];
let response: FakeResponse;
let client: AbortController;
let closed: number;

/** 1 + (2_499 % 15_000): the first heartbeat comes 2.5 seconds after opening. */
const firstHeartbeatMs = 2_500;
const fixedRandom: Random = { nextUint32: () => firstHeartbeatMs - 1 };

function anEvent(seq: number, payloadBytes = 10): ReadEvent {
  return {
    id: EventId.generate(ids),
    seq,
    type: 'example.recorded',
    version: 1,
    occurredAt: '2026-12-12T10:00:00.000Z',
    actor: { kind: 'system', component: 'test' },
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    payload: { text: 'x'.repeat(payloadBytes) },
  };
}

function append(count: number, payloadBytes?: number): void {
  for (let n = 0; n < count; n += 1) {
    events.push(anEvent(events.length + 1, payloadBytes));
  }
}

function open(options: { random?: Random } = {}): FeedSubscriber {
  const log = (level: string) => (details: Record<string, unknown>, message: string) => {
    logged.push({ level, details, message });
  };
  return startEventStream(
    {
      events: {
        read: async (_orgId, afterSeq, limit) => {
          reads += 1;
          readsAtOnce += 1;
          mostReadsAtOnce = Math.max(mostReadsAtOnce, readsAtOnce);
          await readGate;
          readsAtOnce -= 1;
          return events.filter((event) => event.seq > afterSeq).slice(0, limit);
        },
        lastSeq: () => Promise.resolve(events.length),
      },
      isAuthorized: () => Promise.resolve(authorized),
      reads: createReadLimiter({
        maxConcurrent: 4,
        clock,
        slowWaitMs: ioTimeoutMs,
        log: { warn: log('warn') },
      }),
      limits: {
        heartbeatIntervalMs,
        maxBufferedBytes: highWaterMarkBytes,
        drainTimeoutMs,
      },
      ioTimeoutMs,
      timers,
      random: options.random ?? fixedRandom,
      log: { info: log('info'), warn: log('warn'), error: log('error') },
    },
    {
      orgId,
      afterSeq: 0,
      response,
      signal: client.signal,
      onClose: () => {
        closed += 1;
      },
    },
  );
}

beforeEach(() => {
  timers = createManualFeedTimers();
  events = [];
  authorized = true;
  reads = 0;
  readsAtOnce = 0;
  mostReadsAtOnce = 0;
  readGate = undefined;
  logged = [];
  response = new FakeResponse();
  client = new AbortController();
  closed = 0;
});

const closeReason = () =>
  logged.find((line) => line.message === 'live feed closed')?.details['reason'];

describe('heartbeats', () => {
  it('sends a comment first at the random offset, then every interval', async () => {
    open();
    timers.advanceMs(firstHeartbeatMs - 1);
    expect(response.heartbeats()).toBe(0);
    timers.advanceMs(1);
    expect(response.heartbeats()).toBe(1);
    await settle();
    timers.advanceMs(heartbeatIntervalMs);
    expect(response.heartbeats()).toBe(2);
  });

  it('keeps the first heartbeat within the interval, whatever the random number', () => {
    open({ random: { nextUint32: () => heartbeatIntervalMs * 3 + 99 } });
    timers.advanceMs(99);
    expect(response.heartbeats()).toBe(0);
    timers.advanceMs(1);
    expect(response.heartbeats()).toBe(1);
  });

  it('checks access again on a heartbeat with nothing to send, and closes once it has ended', async () => {
    open();
    authorized = false;
    timers.advanceMs(firstHeartbeatMs);
    await settle();
    expect(closeReason()).toBe('access ended');
    expect(response.writableEnded).toBe(true);
    expect(closed).toBe(1);
  });

  it('catches up on a heartbeat with an event that raised no wake', async () => {
    open();
    append(2);
    timers.advanceMs(firstHeartbeatMs);
    await settle();
    expect(response.seqs()).toEqual([1, 2]);
  });

  it('runs one more read after a read in progress, never a second one beside it', async () => {
    const subscriber = open();
    const gate: { open?: () => void } = {};
    readGate = new Promise((resolve) => {
      gate.open = resolve;
    });
    subscriber.wake();
    timers.advanceMs(firstHeartbeatMs);
    subscriber.wake();
    append(1);
    gate.open?.();
    readGate = undefined;
    await settle();
    expect(mostReadsAtOnce).toBe(1);
    expect(reads).toBe(2);
    expect(response.seqs()).toEqual([1]);
  });

  it('keeps the heartbeat check when a plain wake arrives after it during a read', async () => {
    const subscriber = open();
    const gate: { open?: () => void } = {};
    readGate = new Promise((resolve) => {
      gate.open = resolve;
    });
    subscriber.wake();
    timers.advanceMs(firstHeartbeatMs);
    subscriber.wake();
    authorized = false;
    gate.open?.();
    readGate = undefined;
    await settle();
    expect(closeReason()).toBe('access ended');
  });

  it('stops its heartbeat once closed', async () => {
    open();
    expect(timers.repeating).toBe(1);
    client.abort();
    await settle();
    expect(timers.repeating).toBe(0);
    expect(closeReason()).toBe('client disconnected');
  });
});

describe('slow clients', () => {
  it('stops writing at the byte cap until the client reads, then sends the rest', async () => {
    const subscriber = open();
    response.stalled = true;
    append(6, 200);
    const frameBytes = Buffer.byteLength(eventFrame(orgId, events[0] ?? anEvent(1)));
    const framesToCap = Math.ceil(highWaterMarkBytes / frameBytes);
    subscriber.wake();
    await settle();
    expect(response.seqs()).toHaveLength(framesToCap);
    expect(response.writableLength).toBeLessThan(highWaterMarkBytes + frameBytes);

    response.readAll();
    await settle();
    expect(response.seqs()).toEqual([1, 2, 3, 4, 5, 6]);
    expect(closed).toBe(0);
  });

  it('closes a client that does not read within the drain deadline, dropping its buffer', async () => {
    const subscriber = open();
    response.stalled = true;
    append(10, 200);
    subscriber.wake();
    await settle();
    timers.advanceMs(drainTimeoutMs - 1);
    await settle();
    expect(closed).toBe(0);

    timers.advanceMs(1);
    await settle();
    expect(closeReason()).toBe('slow client');
    expect(logged.find((line) => line.message === 'live feed closed')?.level).toBe('warn');
    expect(response.destroyed).toBe(true);
    expect(response.writableEnded).toBe(false);
  });

  it('sends no heartbeat comment to a client it is waiting on', async () => {
    const subscriber = open();
    response.stalled = true;
    append(10, 200);
    subscriber.wake();
    await settle();
    timers.advanceMs(firstHeartbeatMs);
    await settle();
    expect(response.heartbeats()).toBe(0);
  });

  it('keeps a client that reads in time, however large a backlog is', async () => {
    const subscriber = open();
    append(feedBatchSize + 50, 200);
    response.stalled = true;
    subscriber.wake();
    for (let round = 0; round < 100 && response.seqs().length < events.length; round += 1) {
      await settle();
      timers.advanceMs(drainTimeoutMs - 1);
      response.readAll();
      response.stalled = true;
    }
    await settle();
    expect(response.seqs()).toEqual(events.map((event) => event.seq));
    expect(closed).toBe(0);
  });
});
