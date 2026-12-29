import { describe, expect, it } from 'vitest';
import type { ProgressEntry, ProgressRecord, RunJob } from './api.ts';
import {
  contractWords,
  durationWords,
  engineWords,
  isJobOpen,
  jobWords,
  mayHaveWork,
  permissionWords,
  progressRows,
  prunedProgressNotice,
  safeTraceUrl,
} from './run-view.ts';

const base = {
  id: 'job-1',
  stage: 'build',
  attempt: 1,
  queued_at: '2026-12-19T10:00:00.000Z',
  trace_url: null,
};
const leasedAt = '2026-12-19T10:00:05.000Z';
const leasedAtMs = Date.parse(leasedAt);
const noCounts = {
  ...{ limits: null, failure: null, usage: null, setup: null, test: null },
  first_test: null,
};
const completedJob = {
  status: 'completed',
  ...base,
  engine: 'sim',
  contract_version: 1,
  outcome: 'succeeded',
  permissions: null,
  ...noCounts,
  leased_at: leasedAt,
  completed_at: '2026-12-19T10:00:35.000Z',
  progress_pruned_at: null,
} as const satisfies RunJob;

describe('mayHaveWork', () => {
  const ofTicket = {
    kind: 'ticket',
    ticket_id: 'ticket-1',
    ticket_key: 'DEMO-1',
    ticket_title: 'Add a greeting',
  } as const;

  it('is true once a job of a ticket’s run succeeded, and never for a planner', () => {
    const failed = { ...completedJob, outcome: 'failed' } as const;
    expect(mayHaveWork({ subject: ofTicket, jobs: [failed, completedJob] })).toBe(true);
    expect(mayHaveWork({ subject: ofTicket, jobs: [failed] })).toBe(false);
    expect(
      mayHaveWork({ subject: { kind: 'brief', brief_id: 'brief-1' }, jobs: [completedJob] }),
    ).toBe(false);
  });
});

describe('durationWords', () => {
  it.each([
    [0, '0 s'],
    [59_999, '59 s'],
    [192_000, '3 min 12 s'],
    [7_500_000, '2 h 5 min'],
    [-5_000, '0 s'],
  ])('says %i ms as %s', (ms, words) => {
    expect(durationWords(ms)).toBe(words);
  });
});

describe('jobWords', () => {
  it('says a queued job waits for a runner, with no time yet', () => {
    const job: RunJob = { status: 'queued', ...base, waiting_for: null };
    expect(jobWords(job, leasedAtMs + 60_000)).toEqual({
      state: 'Queued',
      holder: 'Waiting for a runner',
      elapsed: undefined,
    });
    expect(isJobOpen(job)).toBe(true);
  });

  it('names the engines a queued job needs when no paired runner has any', () => {
    const job: RunJob = { status: 'queued', ...base, waiting_for: ['alt-sim', 'other'] };
    expect(jobWords(job, 0).holder).toBe('Waiting for a runner with: alt-sim or other');
  });

  it('names the engine of a claimed job, and says when it is not known', () => {
    const queued: RunJob = { status: 'queued', ...base, waiting_for: null };
    const abandoned = {
      status: 'abandoned',
      ...base,
      contract_version: null,
      reason: 'superseded',
      limits: null,
      leased_at: null,
      abandoned_at: leasedAt,
      progress_pruned_at: null,
    } as const;
    expect(engineWords(queued)).toBe('Not chosen yet');
    expect(engineWords({ ...abandoned, engine: 'alt-sim' })).toBe('alt-sim');
    expect(engineWords({ ...abandoned, engine: null })).toBe('Not recorded');
  });

  it('says which contract version a job ran with, and when it is not known', () => {
    expect(contractWords({ status: 'queued', ...base, waiting_for: null })).toBe('Not chosen yet');
    expect(contractWords({ ...completedJob, contract_version: 2 })).toBe('Version 2');
    expect(contractWords({ ...completedJob, contract_version: null })).toBe('Not recorded');
  });

  it('counts the requests allowed and refused once the job has ended', () => {
    expect(permissionWords({ status: 'queued', ...base, waiting_for: null })).toBe(
      'Counted when the job ends',
    );
    expect(permissionWords({ ...completedJob, permissions: { allowed: 4, refused: 2 } })).toBe(
      '4 allowed, 2 refused',
    );
    expect(permissionWords(completedJob)).toBe('Not recorded');
  });

  it('names the runner holding the job, and how long since its lease, by the given clock', () => {
    const job: RunJob = {
      status: 'leased',
      ...base,
      engine: 'sim',
      contract_version: 1,
      limits: null,
      runner: { id: 'runner-1', name: '<b>example-runner</b>' },
      leased_at: leasedAt,
      lease_expires_at: '2026-12-19T10:05:05.000Z',
    };
    expect(jobWords(job, leasedAtMs + 75_000)).toEqual({
      state: 'Running',
      holder: '<b>example-runner</b>',
      elapsed: '1 min 15 s',
    });
  });

  it('measures an ended job up to when it ended', () => {
    const completed: RunJob = {
      status: 'completed',
      ...base,
      engine: 'sim',
      contract_version: 1,
      outcome: 'failed',
      permissions: null,
      ...noCounts,
      leased_at: leasedAt,
      completed_at: '2026-12-19T10:00:35.000Z',
      progress_pruned_at: null,
    };
    expect(jobWords(completed, leasedAtMs + 999_000)).toEqual({
      state: 'Failed',
      holder: 'Finished',
      elapsed: '30 s',
    });
    expect(isJobOpen(completed)).toBe(false);

    const abandoned: RunJob = {
      status: 'abandoned',
      ...base,
      engine: 'sim',
      contract_version: 1,
      reason: 'lease_expired',
      limits: null,
      leased_at: null,
      abandoned_at: '2026-12-19T10:10:00.000Z',
      progress_pruned_at: null,
    };
    expect(jobWords(abandoned, 0)).toEqual({
      state: 'Abandoned',
      holder: 'Its runner stopped answering',
      elapsed: undefined,
    });
  });
});

describe('prunedProgressNotice', () => {
  const ended: RunJob = {
    status: 'completed',
    ...base,
    engine: 'sim',
    contract_version: 1,
    outcome: 'succeeded',
    permissions: null,
    ...noCounts,
    leased_at: leasedAt,
    completed_at: '2026-12-19T10:00:35.000Z',
    progress_pruned_at: null,
  };

  it('says nothing while the entries are kept', () => {
    expect(prunedProgressNotice(ended)).toBeUndefined();
    expect(prunedProgressNotice(undefined)).toBeUndefined();
  });

  it('says when retention removed the entries of a finished job', () => {
    const notice = prunedProgressNotice({
      ...ended,
      progress_pruned_at: '2026-12-20T03:00:00.000Z',
    });
    expect(notice).toMatch(
      /^The session entries of this job were removed on .*2026.* to limit storage\.$/,
    );
  });

  it('says it for an abandoned job too', () => {
    const notice = prunedProgressNotice({
      status: 'abandoned',
      ...base,
      engine: 'sim',
      contract_version: 1,
      reason: 'superseded',
      limits: null,
      leased_at: null,
      abandoned_at: '2026-12-19T10:10:00.000Z',
      progress_pruned_at: '2026-12-20T03:00:00.000Z',
    });
    expect(notice).toContain('were removed on');
  });
});

describe('safeTraceUrl', () => {
  it('links only to http and https URLs', () => {
    expect(safeTraceUrl('http://localhost:16686/trace/abc')).toBe(
      'http://localhost:16686/trace/abc',
    );
    expect(safeTraceUrl('https://traces.example.com/t/abc')).toBe(
      'https://traces.example.com/t/abc',
    );
    expect(safeTraceUrl('javascript:alert(1)')).toBeUndefined();
    expect(safeTraceUrl('not a url')).toBeUndefined();
    expect(safeTraceUrl(null)).toBeUndefined();
  });
});

describe('progressRows', () => {
  const at = (seq: number, entry: ProgressEntry): ProgressRecord => ({
    seq,
    recorded_at: '2026-12-19T10:00:00.000Z',
    entry,
  });

  it('keeps each entry in order, and a tool call in its first place at its latest status', () => {
    const rows = progressRows([
      at(1, { kind: 'message', text: '<img src=x onerror=alert(1)>' }),
      at(2, {
        kind: 'tool_call',
        id: 'call-1',
        title: 'Run tests',
        tool: 'execute',
        status: 'pending',
      }),
      at(3, { kind: 'thought', text: 'Waiting.' }),
      at(4, { kind: 'tool_call', id: 'call-1', title: '', tool: 'execute', status: 'completed' }),
      at(5, {
        kind: 'tool_call',
        id: 'call-2',
        title: 'Read a file',
        tool: 'read',
        status: 'failed',
      }),
      at(6, {
        kind: 'plan',
        entries: [{ content: 'Ship it', status: 'pending', priority: 'low' }],
      }),
    ]);

    expect(rows).toEqual([
      { key: '1', kind: 'message', text: '<img src=x onerror=alert(1)>' },
      { key: '2', kind: 'tool_call', title: 'Run tests', tool: 'execute', status: 'completed' },
      { key: '3', kind: 'thought', text: 'Waiting.' },
      { key: '5', kind: 'tool_call', title: 'Read a file', tool: 'read', status: 'failed' },
      {
        key: '6',
        kind: 'plan',
        entries: [{ content: 'Ship it', status: 'pending', priority: 'low' }],
      },
    ]);
  });

  it('folds 2,000 entries into rows quickly', () => {
    const records = Array.from({ length: 2_000 }, (_, n) =>
      at(n + 1, {
        kind: 'tool_call',
        id: `call-${String(n % 500)}`,
        title: 'x',
        tool: 'read',
        status: 'completed',
      }),
    );
    expect(progressRows(records)).toHaveLength(500);
  });
});
