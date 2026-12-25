import { importLifetimeMs, type ImportedFrom, type ImportFailureReason } from '@crewboard/domain';
import { OrgId, UserId, type ProjectId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createInMemoryImportStore,
  createInMemoryProjectStore,
  createInMemoryRepositoryStore,
  createRecordingTracer,
  type InMemoryProjectStore,
} from '../testing.ts';
import { createProject } from './create-project.ts';
import {
  failImport,
  finishImport,
  readImportSource,
  reportImportPhase,
  requestImport,
  type EndedImport,
} from './repository-imports.ts';

const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const commit = '3b18e512dba79e4c8300dd08aeb37f8e728b8dad';
let clock: ReturnType<typeof createManualClock>;
let ids: ReturnType<typeof createSeededIdGenerator>;
let projects: InMemoryProjectStore;
let orgId: OrgId;
let userId: UserId;
/** What the worker did to the files, in order. */
let fileWork: string[];

beforeEach(() => {
  clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  ids = createSeededIdGenerator(clock, createSeededRandom(51));
  projects = createInMemoryProjectStore();
  orgId = OrgId.generate(ids);
  userId = UserId.generate(ids);
  fileWork = [];
});

const deps = (inOrg = orgId) => ({
  clock,
  ids,
  store: createInMemoryImportStore(projects, inOrg),
  repositories: createInMemoryRepositoryStore(projects, inOrg),
  tracer: createRecordingTracer(),
});

async function aProject(isImported = true): Promise<ProjectId> {
  const created = await createProject(
    { clock, ids, store: projects, tracer: createRecordingTracer() },
    {
      ...{ orgId, createdBy: userId, name: 'Example Project', key: 'CREW', traceId },
      ...{ seed: undefined, isImported },
    },
  );
  if (!created.ok) {
    throw new Error('Expected the project to be created.');
  }
  return created.value.project.id;
}

const url = { host: 'git.example.com', path: '/team/project.git' };
const request = (
  projectId: ProjectId,
  inOrg = orgId,
  from: ImportedFrom = { source: 'bundle', bytes: 1_024 },
) =>
  requestImport(deps(inOrg), {
    ...{ orgId: inOrg, projectId, from, requestedBy: userId, traceId },
  });

async function anAttempt(projectId: ProjectId): Promise<EndedImport> {
  const requested = await request(projectId);
  if (!requested.ok) {
    throw new Error(`Expected the import to start, not ${requested.error.code}.`);
  }
  return { orgId, projectId, importId: requested.value.attempt.id, traceId };
}

const work = (name: string) => () => {
  fileWork.push(name);
  return Promise.resolve();
};
const finish = (attempt: EndedImport, name = 'place') =>
  finishImport(deps(), { ...attempt, commit }, work(name));
const fail = (attempt: EndedImport, reason: ImportFailureReason = 'damaged') =>
  failImport(deps(), { ...attempt, reason }, work('remove'));
const eventTypes = () => projects.events.get(orgId)?.map(({ type }) => type);

describe('requestImport', () => {
  it('starts one attempt, whose event carries the request’s trace', async () => {
    const projectId = await aProject();
    expect(await request(projectId)).toMatchObject({
      ok: true,
      value: { attempt: { projectId, status: 'running', phase: 'queued' }, eventSeq: 2 },
    });
    expect(projects.events.get(orgId)?.at(-1)).toEqual({
      type: 'ImportRequested',
      seq: 2,
      traceId,
    });
  });

  it('refuses a project of another organization as one that does not exist', async () => {
    const projectId = await aProject();
    expect(await request(projectId, OrgId.generate(ids))).toMatchObject({
      ok: false,
      error: { code: 'ProjectNotFound' },
    });
  });

  it('refuses a project crewboard fills itself, and a second attempt meanwhile', async () => {
    expect(await request(await aProject(false))).toMatchObject({
      ok: false,
      error: { code: 'ProjectNotImported' },
    });
    projects = createInMemoryProjectStore();
    const projectId = await aProject();
    await anAttempt(projectId);
    expect(await request(projectId)).toMatchObject({
      ok: false,
      error: { code: 'ImportInProgress' },
    });
    expect(projects.imports.size).toBe(1);
  });
});

describe('an import from a URL', () => {
  it('tells the worker the address, and keeps how much has arrived, until it ends', async () => {
    const projectId = await aProject();
    const requested = await request(projectId, orgId, { source: 'url', url, bytes: 0 });
    if (!requested.ok) {
      throw new Error('Expected the import to start.');
    }
    const importId = requested.value.attempt.id;
    const attempt = { orgId, projectId, importId, traceId };
    const report = { importId, phase: 'fetching', receivedBytes: 4_096 } as const;
    expect(await reportImportPhase(deps(), report)).toBe(true);
    // A phase alone leaves what has arrived as it was.
    expect(await reportImportPhase(deps(), { importId, phase: 'checking' })).toBe(true);
    expect(await readImportSource(deps(), importId)).toMatchObject({
      source: 'url',
      url,
      bytes: 4_096,
    });
    expect(await readImportSource(deps(OrgId.generate(ids)), importId)).toBeUndefined();

    await fail(attempt, 'host_unreachable');
    expect(await readImportSource(deps(), importId)).toBeUndefined();
    expect(await reportImportPhase(deps(), report)).toBe(false);
  });
});

describe('finishImport', () => {
  it('puts the repository in place and records it ready, once', async () => {
    const attempt = await anAttempt(await aProject());
    expect(await finish(attempt)).toEqual({ ok: true, value: 'recorded' });
    expect(await finish(attempt)).toEqual({ ok: true, value: 'already-ended' });

    expect(fileWork).toEqual(['place']);
    expect(projects.imports.get(attempt.importId)?.status).toBe('succeeded');
    expect(projects.readyRepositories.has(attempt.projectId)).toBe(true);
    expect(eventTypes()).toEqual(['ProjectCreated', 'ImportRequested', 'RepositoryReady']);
    expect(await request(attempt.projectId)).toMatchObject({
      ok: false,
      error: { code: 'RepositoryAlreadyReady' },
    });
  });

  it('records nothing when the repository cannot be put in place', async () => {
    const attempt = await anAttempt(await aProject());
    const broken = finishImport(deps(), { ...attempt, commit }, () =>
      Promise.reject(new Error('Example disk fault.')),
    );
    await expect(broken).rejects.toThrow('Example disk fault.');
    expect(projects.imports.get(attempt.importId)?.status).toBe('running');
    expect(projects.readyRepositories.size).toBe(0);
  });
});

describe('failImport', () => {
  it('removes what was in place, keeps the reason, and lets the person try again', async () => {
    const projectId = await aProject();
    const attempt = await anAttempt(projectId);
    expect(await fail(attempt)).toEqual({ ok: true, value: 'recorded' });
    expect(await fail(attempt)).toEqual({ ok: true, value: 'already-ended' });

    expect(fileWork).toEqual(['remove']);
    expect(projects.imports.get(attempt.importId)).toMatchObject({
      status: 'failed',
      reason: 'damaged',
    });
    expect(await finish(await anAttempt(projectId))).toEqual({ ok: true, value: 'recorded' });
  });
});

describe('an attempt that another has replaced', () => {
  it('can no longer report, place a repository, or remove one', async () => {
    const projectId = await aProject();
    const stuck = await anAttempt(projectId);
    clock.advanceMs(importLifetimeMs);
    const current = await anAttempt(projectId);

    expect(await reportImportPhase(deps(), { ...stuck, phase: 'checking' })).toBe(false);
    expect(await finish(stuck, 'stuck')).toEqual({ ok: true, value: 'already-ended' });
    expect(await fail(stuck)).toEqual({ ok: true, value: 'already-ended' });
    expect(fileWork).toEqual([]);
    expect(projects.imports.get(stuck.importId)).toMatchObject({ reason: 'replaced' });

    expect(await reportImportPhase(deps(), { ...current, phase: 'checking' })).toBe(true);
    expect(projects.imports.get(current.importId)).toMatchObject({ phase: 'checking' });
    expect(await finish(current)).toEqual({ ok: true, value: 'recorded' });
  });
});
