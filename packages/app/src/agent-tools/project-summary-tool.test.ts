import {
  readmeStart,
  summaryFormat,
  summaryPipeline,
  type ProjectSummary,
} from '@crewboard/domain';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { createRecordingTracer } from '../testing.ts';
import { readAgentProjectSummary } from './read-tools.ts';
import { anAgentRun } from './test-support.ts';

const signal = createManualCancellation().signal;
const summary: ProjectSummary = {
  tree: { files: 1, folders: [], hidden: 0, unnamed: 0, isPartial: false },
  ...{ languages: [], test: null, install: null },
  pipeline: summaryPipeline('default', [['npm', 'test']]),
  readme: readmeStart('README.md', 'Example'),
};

async function aSetup(role: 'planner' | 'builder' | 'qa') {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const ids = createSeededIdGenerator(clock, createSeededRandom(31));
  const run = await anAgentRun({ clock, ids, role });
  const deps = {
    ...{ clock, tracer: createRecordingTracer(), summaries: run.summaries },
    ...{ jobs: run.jobs.reader, log: run.tools.log },
  };
  const read = () =>
    readAgentProjectSummary(deps, { capability: run.capability, traceId: run.traceId }, signal);
  return { clock, run, read };
}

describe('readAgentProjectSummary', () => {
  it.each(['planner', 'builder', 'qa'] as const)(
    'answers a %s with the summary of its own project, and records the call',
    async (role) => {
      const { run, read } = await aSetup(role);
      const { baseCommit, projectId } = run.job;
      expect(await read()).toEqual({
        ok: true,
        value: { made: undefined, runBaseCommit: baseCommit },
      });
      run.summaries.summaries.set(projectId, {
        ...{ commit: baseCommit, format: summaryFormat, summary },
      });
      expect(await read()).toMatchObject({
        value: { made: { commit: baseCommit, summary }, runBaseCommit: baseCommit },
      });
      const decided = { tool: 'get_project_summary', decision: 'allowed' };
      expect(run.tools.events.map(({ event }) => event)).toMatchObject([
        { version: 3, payload: decided },
        { version: 3, payload: decided },
      ]);
    },
  );

  it('reads nothing for a run that has lost its job', async () => {
    const { clock, run, read } = await aSetup('builder');
    clock.advanceMs(30_000);
    expect(await read()).toMatchObject({ error: { code: 'LeaseExpired' } });
    expect(run.tools.events).toMatchObject([
      { event: { payload: { decision: 'refused', reason: 'lease_expired' } } },
    ]);
  });
});
