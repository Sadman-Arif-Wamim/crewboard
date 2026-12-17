import { maxArtifactsPerJob, maxProgressEntriesPerJob } from '@crewboard/domain';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { createRecordingTracer } from '../testing.ts';
import { anAgentRun } from './test-support.ts';
import { attachAgentArtifact, postAgentProgress, requestAgentReview } from './write-tools.ts';

const signal = createManualCancellation().signal;

async function aSetup() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const ids = createSeededIdGenerator(clock, createSeededRandom(30));
  const run = await anAgentRun({ clock, ids });
  const tracer = createRecordingTracer();
  const deps = {
    clock,
    ids,
    tracer,
    store: run.jobs.storeFor(run.job.orgId),
    log: run.tools.log,
    progress: run.jobs.progressFor(run.job.orgId),
    artifacts: run.tools.artifacts,
    reviews: run.tools.reviews,
    maxArtifactBytes: 20,
  };
  const call = { capability: run.capability, traceId: run.traceId };
  const stored = () => ({
    progress: run.jobs.progressOf(run.job.id),
    artifacts: run.tools.storedArtifacts.map(({ name, text }) => ({ name, text })),
    reviews: run.tools.storedReviews.map(({ summary }) => summary),
  });
  const events = () => run.tools.events.map(({ event }) => event.type);
  return { clock, run, tracer, deps, call, stored, events };
}

describe('the tools that write', () => {
  it('store what the agent sent, each after its recorded decision', async () => {
    const { deps, call, stored, events, run, tracer } = await aSetup();
    expect(await postAgentProgress(deps, { ...call, text: 'Half done.' }, signal)).toEqual({
      ok: true,
      value: undefined,
    });
    const attached = await attachAgentArtifact(
      deps,
      { ...call, name: 'Notes', text: 'Example notes.' },
      signal,
    );
    expect(attached).toEqual({
      ok: true,
      value: { artifactId: run.tools.storedArtifacts[0]?.id },
    });
    expect((await requestAgentReview(deps, { ...call, summary: 'Done.' }, signal)).ok).toBe(true);

    expect(stored()).toEqual({
      progress: [{ kind: 'message', text: 'Half done.' }],
      artifacts: [{ name: 'Notes', text: 'Example notes.' }],
      reviews: ['Done.'],
    });
    expect(events()).toEqual([
      'ToolCallDecided',
      'ToolCallDecided',
      'ArtifactAttached',
      'ToolCallDecided',
      'ReviewRequested',
    ]);
    expect(run.tools.events.every(({ traceId }) => traceId === run.traceId)).toBe(true);
    expect(tracer.spans.map((span) => span.name)).toEqual([
      'app.postAgentProgress',
      'app.attachAgentArtifact',
      'app.requestAgentReview',
    ]);
  });

  it.each(['post_progress', 'attach_artifact', 'request_review'] as const)(
    '%s changes nothing once another runner holds the lease, and records the refusal',
    async (tool) => {
      const { deps, call, stored, run, clock } = await aSetup();
      clock.advanceMs(30_000);
      await run.claim();
      const input = { ...call, name: 'Notes', text: 'Late.', summary: 'Late.' };
      const refused = {
        post_progress: () => postAgentProgress(deps, input, signal),
        attach_artifact: () => attachAgentArtifact(deps, input, signal),
        request_review: () => requestAgentReview(deps, input, signal),
      }[tool];
      expect(await refused()).toMatchObject({ error: { code: 'StaleCapability' } });
      expect(stored()).toEqual({ progress: [], artifacts: [], reviews: [] });
      expect(run.tools.events.map(({ event }) => event.payload)).toMatchObject([
        { tool, decision: 'refused', reason: 'stale_capability' },
      ]);
    },
  );
});

describe('postAgentProgress', () => {
  it('refuses a message over the entry’s limit, and any once the job is full', async () => {
    const { deps, call, stored } = await aSetup();
    expect(await postAgentProgress(deps, { ...call, text: '' }, signal)).toMatchObject({
      error: { code: 'InvalidProgress' },
    });
    expect(stored().progress).toEqual([]);
    const full = {
      ...deps,
      progress: {
        ...deps.progress,
        totals: () => Promise.resolve({ entries: maxProgressEntriesPerJob, bytes: 0 }),
      },
    };
    expect(await postAgentProgress(full, { ...call, text: 'More.' }, signal)).toMatchObject({
      error: { code: 'ProgressLimitReached' },
    });
    expect(stored().progress).toEqual([]);
  });
});

describe('attachAgentArtifact', () => {
  it('refuses text over the configured size, and one artifact too many', async () => {
    const { deps, call, stored } = await aSetup();
    const attach = (text: string) =>
      attachAgentArtifact(deps, { ...call, name: 'Notes', text }, signal);
    expect(await attach('x'.repeat(21))).toMatchObject({ error: { code: 'InvalidArtifact' } });
    for (let count = 0; count < maxArtifactsPerJob; count += 1) {
      expect((await attach('x'.repeat(20))).ok).toBe(true);
    }
    expect(await attach('x')).toMatchObject({ error: { code: 'ArtifactLimitReached' } });
    expect(stored().artifacts).toHaveLength(maxArtifactsPerJob);
  });
});

describe('requestAgentReview', () => {
  it('refuses a blank summary, and a second request of the same lease', async () => {
    const { deps, call, stored } = await aSetup();
    const ask = (summary: string) => requestAgentReview(deps, { ...call, summary }, signal);
    expect(await ask(' ')).toMatchObject({ error: { code: 'InvalidReviewSummary' } });
    expect((await ask('First.')).ok).toBe(true);
    expect(await ask('Second.')).toMatchObject({ error: { code: 'ReviewAlreadyRequested' } });
    expect(stored().reviews).toEqual(['First.']);
  });
});
