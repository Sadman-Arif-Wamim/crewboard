import { parseCommitId, queueStageJob } from '@crewboard/domain';
import {
  err,
  ok,
  OrgId,
  ProjectId,
  RunId,
  StageJobId,
  TicketId,
  type Result,
} from '@crewboard/kernel';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { createRecordingTracer } from '../testing.ts';
import { exampleJobTicket } from '../stage-jobs/test-support.ts';
import {
  runJobNotFound,
  runNotFound,
  type ProgressPage,
  type ProgressPageRequest,
  type RunReader,
  type RunSnapshot,
} from './ports.ts';
import { maxProgressPageSize, readRun, readRunProgress } from './runs.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(5));
const { signal } = createManualCancellation();

function value<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a value: ${JSON.stringify(result.error)}`);
  }
  return result.value;
}

const orgId = OrgId.generate(ids);
const projectId = ProjectId.generate(ids);
const runId = RunId.generate(ids);
const subject = { kind: 'ticket' as const, ticketId: TicketId.generate(ids) };
const { job } = queueStageJob(
  { clock, ids },
  {
    orgId,
    projectId,
    subject,
    runId,
    stage: 'build',
    role: 'builder',
    baseCommit: value(parseCommitId('c0ffee'.padEnd(40, '0'))),
    baseRunId: null,
  },
  undefined,
);

const snapshot: RunSnapshot = {
  runId,
  projectId,
  subject,
  ticket: { key: exampleJobTicket.key, title: exampleJobTicket.title },
  jobs: [
    {
      job,
      leasedAtEpochMs: null,
      progressPrunedAtEpochMs: null,
      traceId: null,
      waitingFor: null,
      limits: null,
    },
  ],
  runnerNames: new Map(),
  eventSeq: 7,
};

const page: ProgressPage = {
  entries: [
    { seq: 4, recordedAtEpochMs: clock.nowEpochMs(), entry: { kind: 'message', text: 'Hi' } },
  ],
  jobEnded: false,
};

/** A reader that knows one run of one job, and records the pages it was asked for. */
function aReader() {
  const asked: ProgressPageRequest[] = [];
  const reader: RunReader = {
    read: (inOrg, id) =>
      Promise.resolve(inOrg === orgId && id === runId ? ok(snapshot) : err(runNotFound)),
    readProgress: (inOrg, id, jobId, request) => {
      asked.push(request);
      if (inOrg !== orgId || id !== runId) {
        return Promise.resolve(err(runNotFound));
      }
      return Promise.resolve(jobId === job.id ? ok(page) : err(runJobNotFound));
    },
  };
  return { reader, asked };
}

describe('readRun', () => {
  it('answers the run of the organization, in a span of its own', async () => {
    const tracer = createRecordingTracer();

    expect(await readRun({ reader: aReader().reader, tracer }, { orgId, runId }, signal)).toEqual(
      ok(snapshot),
    );
    expect(tracer.spans.map((span) => span.name)).toEqual(['app.readRun']);
  });

  it('refuses a run of another organization as one that does not exist', async () => {
    const tracer = createRecordingTracer();

    expect(
      await readRun(
        { reader: aReader().reader, tracer },
        { orgId: OrgId.generate(ids), runId },
        signal,
      ),
    ).toEqual(err(runNotFound));
  });
});

describe('readRunProgress', () => {
  const input = { orgId, runId, jobId: job.id, afterSeq: 3, limit: 50 };

  it('reads the page after the seq it was given, in a span of its own', async () => {
    const tracer = createRecordingTracer();
    const { reader, asked } = aReader();

    expect(await readRunProgress({ reader, tracer }, input, signal)).toEqual(ok(page));
    expect(asked).toEqual([{ afterSeq: 3, limit: 50 }]);
    expect(tracer.spans.map((span) => span.name)).toEqual(['app.readRunProgress']);
  });

  it('refuses a job that is not the run’s', async () => {
    const tracer = createRecordingTracer();

    expect(
      await readRunProgress(
        { reader: aReader().reader, tracer },
        { ...input, jobId: StageJobId.generate(ids) },
        signal,
      ),
    ).toEqual(err(runJobNotFound));
  });

  it('accepts the first entry and the largest page', async () => {
    const tracer = createRecordingTracer();
    const { reader, asked } = aReader();

    await readRunProgress(
      { reader, tracer },
      { ...input, afterSeq: 0, limit: maxProgressPageSize },
      signal,
    );
    await readRunProgress({ reader, tracer }, { ...input, limit: 1 }, signal);

    expect(asked).toEqual([
      { afterSeq: 0, limit: maxProgressPageSize },
      { afterSeq: 3, limit: 1 },
    ]);
  });

  it.each([
    ['an empty page', { limit: 0 }],
    ['a page over the largest', { limit: maxProgressPageSize + 1 }],
    ['a fractional page', { limit: 1.5 }],
    ['a negative seq', { afterSeq: -1 }],
    ['a fractional seq', { afterSeq: 0.5 }],
  ])('refuses %s as a bug, and records the failure', async (_name, change) => {
    const tracer = createRecordingTracer();
    const { reader, asked } = aReader();

    await expect(
      readRunProgress({ reader, tracer }, { ...input, ...change }, signal),
    ).rejects.toThrow(RangeError);
    expect(asked).toEqual([]);
    expect(tracer.spans[0]?.failed).toBe(true);
  });
});
