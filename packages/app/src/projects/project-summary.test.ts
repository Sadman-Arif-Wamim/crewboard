import {
  parseCommitId,
  readmeStart,
  summaryFormat,
  summaryPipeline,
  type CommitId,
  type ProjectSummary,
} from '@crewboard/domain';
import { OrgId, ProjectId, UserId } from '@crewboard/kernel';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import {
  createInMemoryProjectStore,
  createInMemorySummaries,
  createRecordingTracer,
} from '../testing.ts';
import { createProject } from './create-project.ts';
import { readProjectSummary, updateProjectSummary } from './project-summary.ts';

const signal = createManualCancellation().signal;

function commitOf(letter: string): CommitId {
  const commit = parseCommitId(letter.repeat(40));
  if (!commit.ok) {
    throw new Error('Expected a commit.');
  }
  return commit.value;
}
const [first, second] = [commitOf('a'), commitOf('b')];

/** A summary that names its commit, so a test sees which one was saved. */
const summaryAt = (commit: CommitId): ProjectSummary => ({
  tree: { files: 1, folders: [], hidden: 0, unnamed: 0, isPartial: false },
  ...{ languages: [], test: null, install: null },
  pipeline: summaryPipeline('default', [['npm', 'test']]),
  readme: readmeStart('README.md', commit),
});

async function aSetup() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const ids = createSeededIdGenerator(clock, createSeededRandom(11));
  const tracer = createRecordingTracer();
  const projects = createInMemoryProjectStore();
  const store = createInMemorySummaries(projects);
  const orgId = OrgId.generate(ids);
  const created = await createProject(
    { clock, ids, tracer, store: projects },
    {
      ...{ orgId, createdBy: UserId.generate(ids), name: 'Example', key: 'EXAMPLE' },
      ...{ seed: undefined, traceId: '4bf92f3577b34da6a3ce929d0e0e4736' },
    },
  );
  if (!created.ok) {
    throw new Error('Expected a project.');
  }
  const project = { orgId, projectId: created.value.project.id };
  /** Main's tip; a test moves it. */
  const main = { tip: first };
  const summarized: CommitId[] = [];
  const deps = {
    ...{ clock, store, tracer },
    readMain: () => Promise.resolve(main.tip),
    summarize: (_project: unknown, commit: CommitId) => {
      summarized.push(commit);
      return Promise.resolve(summaryAt(commit));
    },
  };
  return { ids, tracer, store, project, main, summarized, deps };
}

describe('updateProjectSummary', () => {
  it('saves main’s summary, and makes it again only once main has moved', async () => {
    const { deps, project, main, store, summarized, tracer } = await aSetup();
    expect(await updateProjectSummary(deps, project, signal)).toEqual({
      ...{ kind: 'saved', commit: first },
    });
    expect(await updateProjectSummary(deps, project, signal)).toEqual({
      ...{ kind: 'current', commit: first },
    });
    main.tip = second;
    await updateProjectSummary(deps, project, signal);

    expect(summarized).toEqual([first, second]);
    expect(store.summaries.get(project.projectId)).toEqual({
      ...{ commit: second, format: summaryFormat, summary: summaryAt(second) },
    });
    expect(tracer.spans[0]?.name).toBe('app.createProject');
    expect(tracer.spans[1]?.name).toBe('app.updateProjectSummary');
  });

  it('replaces a summary in an older format, of the same commit too', async () => {
    const { deps, project, store } = await aSetup();
    const old = { commit: first, format: summaryFormat - 1, summary: summaryAt(first) };
    store.summaries.set(project.projectId, old);
    expect(await updateProjectSummary(deps, project, signal)).toMatchObject({ kind: 'saved' });
    expect(store.summaries.get(project.projectId)?.format).toBe(summaryFormat);
  });

  it('leaves a summary in a newer format alone', async () => {
    const { deps, project, main, store, summarized } = await aSetup();
    const newer = { commit: first, format: summaryFormat + 1, summary: summaryAt(first) };
    store.summaries.set(project.projectId, newer);
    main.tip = second;
    expect(await updateProjectSummary(deps, project, signal)).toEqual({ kind: 'newer_format' });
    expect(store.summaries.get(project.projectId)).toBe(newer);
    expect(summarized).toEqual([]);
  });

  it('never puts an older commit over a newer one that was saved meanwhile', async () => {
    const { deps, project, main, store, summarized } = await aSetup();
    const slow = {
      ...deps,
      summarize: async (of: unknown, commit: CommitId) => {
        if (commit === first) {
          // Main moves and another worker is faster, while this one still reads the older commit.
          main.tip = second;
          await updateProjectSummary(deps, project, signal);
        }
        return deps.summarize(of, commit);
      },
    };
    expect(await updateProjectSummary(slow, project, signal)).toEqual({
      ...{ kind: 'current', commit: second },
    });
    expect(store.summaries.get(project.projectId)?.commit).toBe(second);
    expect(summarized).toEqual([second, first]);
  });

  it('gives up after losing again and again', async () => {
    const { deps, project } = await aSetup();
    const store = { ...deps.store, save: () => Promise.resolve(false) };
    await expect(updateProjectSummary({ ...deps, store }, project, signal)).rejects.toThrow(
      'Others kept replacing',
    );
  });
});

describe('readProjectSummary', () => {
  it('answers the summary, or that there is none yet', async () => {
    const { deps, project, store, tracer } = await aSetup();
    const read = () => readProjectSummary({ reader: store, tracer }, project, signal);
    expect(await read()).toEqual({ ok: true, value: undefined });
    await updateProjectSummary(deps, project, signal);
    expect(await read()).toMatchObject({ value: { commit: first, summary: summaryAt(first) } });
  });

  it('knows no project of another organization', async () => {
    const { project, ids, store, tracer } = await aSetup();
    const read = (of: typeof project) => readProjectSummary({ reader: store, tracer }, of, signal);
    const notFound = { error: { code: 'ProjectNotFound' } };
    expect(await read({ ...project, orgId: OrgId.generate(ids) })).toMatchObject(notFound);
    expect(await read({ ...project, projectId: ProjectId.generate(ids) })).toMatchObject(notFound);
  });
});
