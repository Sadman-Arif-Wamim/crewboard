import { describe, expect, it } from 'vitest';
import {
  admitProgress,
  maxProgressBatchBytes,
  maxProgressBytesPerJob,
  maxProgressEntriesPerBatch,
  maxProgressEntriesPerJob,
  maxProgressTextBytes,
  parseProgressBatch,
  progressEntryBytes,
  progressEntryJsonSchema,
  type ProgressEntry,
} from './progress.ts';

const message: ProgressEntry = { kind: 'message', text: 'Adding a greeting module.' };

describe('parseProgressBatch', () => {
  it('accepts every kind of entry', () => {
    const batch = [
      message,
      { kind: 'thought', text: 'The ticket asks for one module.' },
      {
        kind: 'tool_call',
        id: 'call-1',
        title: 'Write src/greeting.js',
        tool: 'edit',
        status: 'completed',
      },
      {
        kind: 'permission',
        title: 'Run the tests',
        tool: 'execute',
        decision: 'refused',
        reason: 'commands_not_allowed',
      },
      { kind: 'permission', title: 'Edit', tool: 'edit', decision: 'allowed', reason: null },
      {
        kind: 'plan',
        entries: [{ content: 'Write the module', status: 'pending', priority: 'high' }],
      },
    ];
    expect(parseProgressBatch(batch)).toEqual({ ok: true, value: batch });
  });

  it('refuses an empty batch, too many entries, and unknown fields or kinds', () => {
    expect(parseProgressBatch([]).ok).toBe(false);
    expect(parseProgressBatch(Array(maxProgressEntriesPerBatch + 1).fill(message)).ok).toBe(false);
    expect(parseProgressBatch([{ ...message, extra: true }]).ok).toBe(false);
    expect(parseProgressBatch([{ kind: 'terminal', text: 'ls' }])).toMatchObject({
      ok: false,
      error: { code: 'InvalidProgress' },
    });
  });

  it('counts each code point at the edges of UTF-8’s lengths', () => {
    const empty = progressEntryBytes({ kind: 'message', text: '' });
    const bytesOf = (code: number) =>
      progressEntryBytes({ kind: 'message', text: String.fromCodePoint(code) }) - empty;
    // JSON escapes U+007F as itself, so it is one byte, like every code point below 0x80.
    expect([0x7f, 0x80, 0x7ff, 0x800, 0xffff, 0x10000].map(bytesOf)).toEqual([1, 2, 2, 3, 3, 4]);
  });

  it('says which entry and field is wrong', () => {
    expect(parseProgressBatch([message, { kind: 'message', text: '' }])).toMatchObject({
      ok: false,
      error: {
        code: 'InvalidProgress',
        message: expect.stringMatching(/^entries\.1\.text /) as string,
      },
    });
    expect(parseProgressBatch('not a list')).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/^entries /) as string },
    });
  });

  it('accepts a batch of exactly the byte limit', () => {
    const overhead = progressEntryBytes({ kind: 'message', text: '' });
    const perEntry = Math.floor(maxProgressBatchBytes / 8);
    const entry = { kind: 'message', text: 'x'.repeat(perEntry - overhead) } as const;
    const batch = Array.from({ length: 8 }, () => entry);
    expect(batch.reduce((sum, item) => sum + progressEntryBytes(item), 0)).toBe(
      maxProgressBatchBytes,
    );
    expect(parseProgressBatch(batch).ok).toBe(true);
    expect(parseProgressBatch([...batch, message])).toMatchObject({
      ok: false,
      error: {
        code: 'InvalidProgress',
        message: `A batch must be at most ${String(maxProgressBatchBytes)} bytes.`,
      },
    });
  });

  it('describes an entry for the API with the same schema', () => {
    expect(progressEntryJsonSchema().safeParse(message).success).toBe(true);
  });

  it('counts bytes as UTF-8 does', () => {
    expect(progressEntryBytes({ kind: 'message', text: 'aé€😀' })).toBe(
      JSON.stringify({ kind: 'message', text: '' }).length + 1 + 2 + 3 + 4,
    );
  });

  it('bounds an entry’s text in bytes, not characters', () => {
    const fits = 'é'.repeat(maxProgressTextBytes / 2);
    expect(parseProgressBatch([{ kind: 'message', text: fits }]).ok).toBe(true);
    expect(parseProgressBatch([{ kind: 'message', text: `${fits}x` }]).ok).toBe(false);
  });

  it('bounds a whole batch in bytes', () => {
    const big = { kind: 'message', text: 'x'.repeat(maxProgressTextBytes - 100) };
    const count = Math.ceil(maxProgressBatchBytes / maxProgressTextBytes) + 1;
    expect(parseProgressBatch(Array(count).fill(big))).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('at most') as string },
    });
  });
});

describe('admitProgress', () => {
  it('adds the batch to the job’s totals', () => {
    expect(admitProgress({ entries: 2, bytes: 10 }, [message])).toEqual({
      ok: true,
      value: { entries: 3, bytes: 10 + progressEntryBytes(message) },
    });
  });

  it('refuses a batch that would pass the job’s entry or byte limit', () => {
    expect(admitProgress({ entries: maxProgressEntriesPerJob, bytes: 0 }, [message])).toMatchObject(
      { ok: false, error: { code: 'ProgressLimitReached' } },
    );
    expect(admitProgress({ entries: 0, bytes: maxProgressBytesPerJob }, [message]).ok).toBe(false);
    expect(
      admitProgress(
        {
          entries: maxProgressEntriesPerJob - 1,
          bytes: maxProgressBytesPerJob - progressEntryBytes(message),
        },
        [message],
      ).ok,
    ).toBe(true);
  });
});
