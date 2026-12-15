import { OrgId, ProjectId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createInMemoryProjectStore,
  createInMemoryRepositoryStore,
  createRecordingTracer,
  type InMemoryProjectStore,
  type InMemoryRepositoryStore,
  type RecordingTracer,
} from '../testing.ts';
import { createProject } from './create-project.ts';
import { recordRepositoryReady } from './record-repository-ready.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(7));
const projectTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const commit = '3b18e512dba79e4c8300dd08aeb37f8e728b8dad';

let projects: InMemoryProjectStore;
let store: InMemoryRepositoryStore;
let tracer: RecordingTracer;
let orgId: OrgId;
let projectId: ProjectId;

beforeEach(async () => {
  projects = createInMemoryProjectStore();
  tracer = createRecordingTracer();
  orgId = OrgId.generate(ids);
  store = createInMemoryRepositoryStore(projects, orgId);
  const created = await createProject(
    { clock, ids, store: projects, tracer },
    {
      orgId,
      createdBy: UserId.generate(ids),
      name: 'Example Project',
      key: 'CREW',
      seed: undefined,
      traceId: projectTraceId,
    },
  );
  if (!created.ok) {
    throw new Error('Expected the project to be created.');
  }
  projectId = created.value.project.id;
});

function record(input: { initialCommit?: string; projectId?: ProjectId } = {}) {
  return recordRepositoryReady(
    { clock, store, tracer },
    {
      orgId,
      projectId: input.projectId ?? projectId,
      initialCommit: input.initialCommit ?? commit,
      traceId: projectTraceId,
    },
  );
}

describe('recordRepositoryReady', () => {
  it('records the repository and appends repository.ready under the project’s trace', async () => {
    expect(await record()).toEqual({ ok: true, value: { kind: 'recorded', eventSeq: 2 } });
    expect(store.repositories).toEqual([
      { orgId, projectId, initialCommit: commit, readyAtEpochMs: clock.nowEpochMs() },
    ]);
    expect(projects.events.get(orgId)?.at(-1)).toEqual({
      type: 'RepositoryReady',
      seq: 2,
      traceId: projectTraceId,
    });
  });

  it('appends nothing when it runs again, and returns what was recorded first', async () => {
    await record();
    const readyAtEpochMs = clock.nowEpochMs();
    clock.advanceMs(60_000);

    expect(await record()).toEqual({
      ok: true,
      value: {
        kind: 'already-recorded',
        repository: { orgId, projectId, initialCommit: commit, readyAtEpochMs },
      },
    });
    expect(projects.events.get(orgId)).toHaveLength(2);
  });

  it.each([
    ['an invalid commit ID', { initialCommit: commit.toUpperCase() }, 'InvalidCommitId'],
    ['an unknown project', { projectId: ProjectId.generate(ids) }, 'ProjectNotFound'],
  ])('refuses %s and appends nothing', async (_case, input, code) => {
    expect(await record(input)).toMatchObject({ ok: false, error: { code } });
    expect(store.repositories).toEqual([]);
    expect(projects.events.get(orgId)).toHaveLength(1);
  });

  it('refuses a project of another organization', async () => {
    store = createInMemoryRepositoryStore(projects, OrgId.generate(ids));
    expect(await record()).toMatchObject({ ok: false, error: { code: 'ProjectNotFound' } });
  });

  it('runs in an app.recordRepositoryReady span that records an expected failure by its code', async () => {
    await record({ initialCommit: 'not-a-commit' });
    expect(tracer.spans.at(-1)).toEqual({
      name: 'app.recordRepositoryReady',
      attributes: { 'crewboard.error.code': 'InvalidCommitId' },
      exception: undefined,
      failed: false,
    });
  });

  it('marks its span failed when storage throws', async () => {
    const failure = new Error('Example storage failure.');
    store = { ...store, record: () => Promise.reject(failure) };
    await expect(record()).rejects.toBe(failure);
    expect(tracer.spans.at(-1)).toMatchObject({ name: 'app.recordRepositoryReady', failed: true });
  });
});

describe('the in-memory repository store', () => {
  it('reads a project’s starting point, and refuses an unknown project', async () => {
    expect(await store.startingPointOf(projectId)).toEqual({ ok: true, value: { kind: 'empty' } });
    expect(await store.startingPointOf(ProjectId.generate(ids))).toMatchObject({
      ok: false,
      error: { code: 'ProjectNotFound' },
    });
  });
});
