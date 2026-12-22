import { describe, expect, it } from 'vitest';
import type { ProgressRecord } from './api.ts';
import {
  followProgress,
  parseProgressRecord,
  progressFlushMs,
  progressStreamUrl,
  type ProgressHandlers,
  type ProgressState,
} from './progress-stream.ts';

const job = { organizationId: 'org 1', runId: 'run-1', jobId: 'job-1' };

function frame(
  seq: number,
  entry: Record<string, unknown> = { kind: 'message', text: `Step ${String(seq)}` },
) {
  return JSON.stringify({ seq, recorded_at: '2026-12-19T10:00:00.000Z', entry });
}

/** A stream whose connections and timers the test drives by hand. */
function aStream() {
  const connections: { url: string; handlers: ProgressHandlers; closed: boolean }[] = [];
  const timers: { delayMs: number; callback: () => void; cancelled: boolean }[] = [];
  const received: ProgressRecord[][] = [];
  const states: ProgressState[] = [];
  const follower = followProgress({
    job,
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
    onRecords: (records) => {
      received.push([...records]);
    },
    onState: (state) => {
      states.push(state);
    },
  });
  const current = () => {
    const connection = connections.at(-1);
    if (connection === undefined) {
      throw new Error('No connection was opened.');
    }
    return connection;
  };
  /** Runs the newest waiting timer that was not cancelled. */
  const fire = () => {
    const timer = timers.filter((candidate) => !candidate.cancelled).at(-1);
    if (timer === undefined) {
      throw new Error('No timer is waiting.');
    }
    timer.cancelled = true;
    timer.callback();
    return timer.delayMs;
  };
  const seqs = () => received.map((batch) => batch.map((record) => record.seq));
  return { follower, connections, timers, states, current, fire, seqs };
}

describe('progressStreamUrl', () => {
  it('names the organization, run and job, and where to start', () => {
    expect(progressStreamUrl(job, 0)).toBe(
      '/v1/orgs/org%201/runs/run-1/jobs/job-1/progress/stream?after=0',
    );
  });
});

describe('parseProgressRecord', () => {
  it('reads each kind of entry, keeping agent text exactly as written', () => {
    const entries = [
      { kind: 'message', text: '<script>alert(1)</script>' },
      { kind: 'thought', text: 'Thinking.' },
      {
        kind: 'tool_call',
        id: 'call-1',
        title: 'Run tests',
        tool: 'execute',
        status: 'in_progress',
      },
      {
        kind: 'permission',
        title: 'Run tests',
        tool: 'execute',
        decision: 'refused',
        reason: 'commands_not_allowed',
      },
      { kind: 'permission', title: 'Edit', tool: 'edit', decision: 'allowed', reason: null },
      { kind: 'plan', entries: [{ content: 'Write it', status: 'pending', priority: 'high' }] },
    ];
    for (const entry of entries) {
      expect(parseProgressRecord(frame(3, entry))).toEqual({
        seq: 3,
        recorded_at: '2026-12-19T10:00:00.000Z',
        entry,
      });
    }
  });

  it.each([
    ['not JSON', '{'],
    ['no seq', JSON.stringify({ recorded_at: 'x', entry: { kind: 'message', text: 'x' } })],
    ['seq 0', frame(0)],
    ['an unknown kind', frame(1, { kind: 'html', html: '<b>x</b>' })],
    [
      'a tool of no known kind',
      frame(1, { kind: 'tool_call', id: 'a', title: 'b', tool: 'x', status: 'pending' }),
    ],
    [
      'a permission with an unknown reason',
      frame(1, {
        ...{ kind: 'permission', title: 'b', tool: 'edit', decision: 'refused' },
        reason: 'x',
      }),
    ],
    [
      'a plan entry without content',
      frame(1, { kind: 'plan', entries: [{ status: 'pending', priority: 'low' }] }),
    ],
  ])('refuses %s', (_name, data) => {
    expect(parseProgressRecord(data)).toBeUndefined();
  });
});

describe('followProgress', () => {
  it('starts from the first entry and hands over arrivals together', () => {
    const stream = aStream();
    expect(stream.current().url).toContain('?after=0');
    stream.current().handlers.onOpen();
    stream.current().handlers.onMessage(frame(1));
    stream.current().handlers.onMessage(frame(2));
    expect(stream.seqs()).toEqual([]);

    expect(stream.fire()).toBe(progressFlushMs);
    expect(stream.seqs()).toEqual([[1, 2]]);
    expect(stream.states).toEqual(['connecting', 'live']);
  });

  it('reopens a dropped stream after the last entry, and never shows one twice', () => {
    const stream = aStream();
    stream.current().handlers.onMessage(frame(1));
    stream.current().handlers.onMessage(frame(2));
    stream.current().handlers.onError(false);
    expect(stream.connections[0]?.closed).toBe(true);
    expect(stream.seqs()).toEqual([[1, 2]]);

    stream.fire();
    expect(stream.current().url).toContain('?after=2');
    stream.current().handlers.onMessage(frame(2));
    stream.current().handlers.onMessage(frame(3));
    stream.fire();
    expect(stream.seqs()).toEqual([[1, 2], [3]]);
    expect(stream.states).toContain('reconnecting');
  });

  it('backs off longer after each refusal, without opening at once', () => {
    const stream = aStream();
    stream.current().handlers.onError(true);
    const first = stream.fire();
    stream.current().handlers.onError(true);
    const second = stream.fire();
    expect(second).toBeGreaterThan(first);
    expect(stream.connections).toHaveLength(3);
  });

  it('stops for good once the job has ended', () => {
    const stream = aStream();
    stream.current().handlers.onMessage(frame(1));
    stream.current().handlers.onDone();

    expect(stream.seqs()).toEqual([[1]]);
    expect(stream.current().closed).toBe(true);
    expect(stream.states.at(-1)).toBe('ended');
    expect(stream.timers.filter((timer) => !timer.cancelled)).toEqual([]);
  });

  it('hands over nothing, and reconnects never, once stopped', () => {
    const stream = aStream();
    stream.current().handlers.onMessage(frame(1));
    stream.current().handlers.onError(false);
    stream.follower.stop();

    expect(stream.timers.filter((timer) => !timer.cancelled)).toEqual([]);
    expect(stream.connections).toHaveLength(1);
  });
});
