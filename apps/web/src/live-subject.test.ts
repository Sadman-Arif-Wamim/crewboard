import { describe, expect, it } from 'vitest';
import type { FeedHandlers } from './live-feed.ts';
import { followSubject, parseSubjectEvent, type FollowSubjectOptions } from './live-subject.ts';

const organizationId = 'org-1';

function eventData(seq: number, payload: Record<string, unknown>): string {
  return JSON.stringify({ seq, type: 'stage_job.claimed', version: 2, payload });
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) {
    await Promise.resolve();
  }
}

/** A follower of run-1 whose connections, timers and reads the test drives by hand. */
function aFollower(overrides: Partial<FollowSubjectOptions> = {}) {
  const connections: { url: string; handlers: FeedHandlers; closed: boolean }[] = [];
  const timers: { delayMs: number; callback: () => void; cancelled: boolean }[] = [];
  let reads = 0;
  const follower = followSubject({
    organizationId,
    afterSeq: 7,
    connect: (url, handlers) => {
      const connection = { url, handlers, closed: false };
      connections.push(connection);
      return {
        close: () => {
          connection.closed = true;
        },
      };
    },
    setTimer: (callback, delayMs) => {
      const timer = { delayMs, callback, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    random: () => 0.5,
    isAbout: (event) => event.runId === 'run-1',
    read: () => {
      reads += 1;
      return Promise.resolve(40);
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
  const fire = () => {
    const timer = timers.filter((candidate) => !candidate.cancelled).at(-1);
    if (timer === undefined) {
      throw new Error('No timer is waiting.');
    }
    timer.cancelled = true;
    timer.callback();
  };
  return { follower, connections, current, fire, reads: () => reads };
}

describe('parseSubjectEvent', () => {
  it('names the event’s brief and run, when its payload has them', () => {
    expect(parseSubjectEvent(eventData(9, { run_id: 'run-1', brief_id: 'brief-1' }))).toEqual({
      seq: 9,
      briefId: 'brief-1',
      runId: 'run-1',
    });
    expect(parseSubjectEvent(eventData(3, { ticket_id: 'ticket-1' }))).toEqual({
      seq: 3,
      briefId: undefined,
      runId: undefined,
    });
  });

  it.each(['{', '1', JSON.stringify({ seq: -1, payload: {} }), JSON.stringify({ seq: 2 })])(
    'refuses %s',
    (data) => {
      expect(parseSubjectEvent(data)).toBeUndefined();
    },
  );
});

describe('followSubject', () => {
  it('reads again for events about its subject only, once for a batch', async () => {
    const live = aFollower();
    expect(live.current().url).toBe('/v1/orgs/org-1/events/stream?after=7');

    live.current().handlers.onMessage(eventData(8, { run_id: 'run-2' }));
    await settle();
    expect(live.reads()).toBe(0);

    live.current().handlers.onMessage(eventData(9, { run_id: 'run-1' }));
    live.current().handlers.onMessage(eventData(10, { run_id: 'run-1' }));
    await settle();
    expect(live.reads()).toBe(1);
    expect(live.connections).toHaveLength(1);
  });

  it('reopens a dropped stream after the last event received', () => {
    const live = aFollower();
    live.current().handlers.onMessage(eventData(12, { run_id: 'run-2' }));
    live.current().handlers.onError(false);
    expect(live.connections[0]?.closed).toBe(true);

    live.fire();
    expect(live.current().url).toBe('/v1/orgs/org-1/events/stream?after=12');
  });

  it('reads again after a refusal, then reopens after that read', async () => {
    const live = aFollower();
    live.current().handlers.onError(true);
    live.fire();
    await settle();

    expect(live.reads()).toBe(1);
    expect(live.current().url).toBe('/v1/orgs/org-1/events/stream?after=40');
  });

  it('stops following when a read fails, which has shown why', async () => {
    const live = aFollower({ read: () => Promise.reject(new Error('Example failure.')) });
    live.current().handlers.onMessage('not an event');
    await settle();

    expect(live.current().closed).toBe(true);
    expect(live.connections).toHaveLength(1);
  });

  it('opens nothing more once stopped', async () => {
    const live = aFollower();
    live.current().handlers.onMessage('not an event');
    live.follower.stop();
    await settle();

    expect(live.reads()).toBe(0);
    expect(live.connections).toHaveLength(1);
  });
});
