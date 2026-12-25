import {
  failImport,
  finishImport,
  readImportSource,
  reportImportPhase,
  requestImport,
} from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import { eventCatalogue, importLifetimeMs, type ImportedFrom } from '@crewboard/domain';
import type { ImportId, OrgId, ProjectId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { anImport, anImportedProject, anOrganization, aUser } from '../test-support/seed.ts';
import { withOrgTransaction, type OrgTransaction } from '../transaction.ts';
import { importStoreIn, runningImportIds } from './import-store.ts';
import { createRepositoryReader } from './repository-reader.ts';
import { repositoryStoreIn } from './repository-store.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(51));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const commit = '3b18e512dba79e4c8300dd08aeb37f8e728b8dad';
const nothing = () => Promise.resolve();

let postgres: TestPostgres;
let orgId: OrgId;
let userId: UserId;
let projectId: ProjectId;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

beforeEach(async () => {
  orgId = await anOrganization(postgres.owner, ids);
  userId = await aUser(postgres.owner, ids);
  projectId = await anImportedProject(postgres.owner, ids, orgId);
});

const inTransaction = <T>(work: (transaction: OrgTransaction) => Promise<T>) =>
  withOrgTransaction(postgres.app, orgId, work, { signal: AbortSignal.timeout(10_000) });
const depsIn = (transaction: OrgTransaction) => ({
  clock,
  ids,
  store: importStoreIn(transaction, eventStore),
  repositories: repositoryStoreIn(transaction, eventStore),
  tracer: createRecordingTracer(),
});

const request = (from: ImportedFrom = { source: 'bundle', bytes: 4_000_000_000 }) =>
  inTransaction((transaction) =>
    requestImport(depsIn(transaction), {
      ...{ orgId, projectId, from, requestedBy: userId, traceId },
    }),
  );
async function anAttempt(from?: ImportedFrom): Promise<ImportId> {
  const requested = await request(from);
  if (!requested.ok) {
    throw new Error(requested.error.message);
  }
  return requested.value.attempt.id;
}
const finish = (importId: ImportId, place = nothing) =>
  inTransaction((transaction) =>
    finishImport(depsIn(transaction), { orgId, projectId, importId, commit, traceId }, place),
  );
const attempts = async (): Promise<readonly unknown[]> =>
  (
    await postgres.owner.query<object>(
      'SELECT id, status, phase, reason, bytes FROM project_imports WHERE org_id = $1 ORDER BY id',
      [orgId],
    )
  ).rows;
const events = async (): Promise<readonly unknown[]> =>
  (
    await postgres.owner.query<object>(
      'SELECT type, actor, payload FROM events WHERE org_id = $1 ORDER BY seq',
      [orgId],
    )
  ).rows;

describe('importStoreIn', () => {
  it('stores an attempt, its phases and its success, with the events beside them', async () => {
    const id = await anAttempt();
    const reported = await inTransaction((transaction) =>
      reportImportPhase(depsIn(transaction), { importId: id, phase: 'checking' }),
    );
    expect(reported).toBe(true);
    const reader = createRepositoryReader({ pool: postgres.app });
    const stateIn = (inOrg: OrgId) => reader.stateOf(inOrg, projectId, AbortSignal.timeout(5_000));
    expect(await stateIn(orgId)).toEqual({ projectKey: 'IMPORT', isReady: false });
    expect(await finish(id)).toEqual({ ok: true, value: 'recorded' });

    expect(await stateIn(orgId)).toEqual({ projectKey: 'IMPORT', isReady: true });
    expect(await stateIn(await anOrganization(postgres.owner, ids))).toBeUndefined();
    expect(await attempts()).toEqual([
      { id, status: 'succeeded', phase: 'checking', reason: null, bytes: '4000000000' },
    ]);
    const ofProject = { org_id: orgId, project_id: projectId };
    expect(await events()).toMatchObject([
      {
        type: 'repository.import_requested',
        payload: { ...ofProject, import_id: id, source: 'bundle', requested_by: userId },
      },
      { type: 'repository.ready', payload: { ...ofProject, initial_commit: commit } },
    ]);
  });

  it('keeps the address and how much has arrived, and puts neither in an event', async () => {
    const url = { host: 'git.example.com', path: '/team/project.git' };
    const importId = await anAttempt({ source: 'url', url, bytes: 0 });
    const source = () =>
      inTransaction((transaction) => readImportSource(depsIn(transaction), importId));
    const report = (receivedBytes?: number) =>
      inTransaction((transaction) =>
        reportImportPhase(depsIn(transaction), {
          ...{ importId, phase: 'fetching' },
          ...(receivedBytes === undefined ? {} : { receivedBytes }),
        }),
      );
    expect(await report(4_096)).toBe(true);
    expect(await report()).toBe(true);
    expect(await source()).toMatchObject({ source: 'url', url, bytes: 4_096 });
    expect(await finish(importId)).toEqual({ ok: true, value: 'recorded' });
    expect(await source()).toBeUndefined();

    const recorded = await events();
    expect(recorded).toMatchObject([
      { type: 'repository.import_requested', payload: { source: 'url' } },
      { type: 'repository.ready' },
    ]);
    expect(JSON.stringify(recorded)).not.toContain('example.com');
  });

  it.each([
    ['a password', 'https://me:example-secret@git.example.com/project'],
    ['a query', 'https://git.example.com/project?token=example-secret'],
    ['a fragment', 'https://git.example.com/project#example-secret'],
    ['another protocol', 'http://git.example.com/project'],
  ])('cannot hold an address with %s, whatever writes it', async (_name, url) => {
    const attempt = { orgId, projectId, requestedBy: userId, url };
    await expect(anImport(postgres.owner, ids, attempt)).rejects.toThrow(
      'project_imports_url_plain',
    );
  });

  it('lets only one of two requests at once start an attempt', async () => {
    const codes = (await Promise.all([request(), request()])).map((result) =>
      result.ok ? 'started' : result.error.code,
    );
    expect(codes.toSorted()).toEqual(['ImportInProgress', 'started']);
    expect(await attempts()).toHaveLength(1);
  });

  it('keeps an attempt running when its repository cannot be put in place', async () => {
    const id = await anAttempt();
    const place = () => Promise.reject(new Error('Example disk fault.'));
    await expect(finish(id, place)).rejects.toThrow('Example disk fault.');
    expect(await attempts()).toMatchObject([{ id, status: 'running' }]);
    expect(await events()).toHaveLength(1);
  });

  it('records why an attempt failed, and allows another', async () => {
    const importId = await anAttempt();
    const failed = await inTransaction((transaction) =>
      failImport(
        depsIn(transaction),
        { orgId, projectId, importId, reason: 'too_large', traceId },
        nothing,
      ),
    );
    expect(failed).toEqual({ ok: true, value: 'recorded' });
    expect((await events()).at(-1)).toMatchObject({
      type: 'repository.import_failed',
      actor: { kind: 'system', component: 'import' },
      payload: { import_id: importId, reason: 'too_large' },
    });
    clock.advanceMs(1);
    const second = await anAttempt();
    const running = await runningImportIds(postgres.app, orgId, AbortSignal.timeout(5_000));
    expect(running).toEqual(new Set([second]));
    expect(await attempts()).toMatchObject([{ status: 'failed' }, { status: 'running' }]);
  });

  it('replaces an attempt that has expired, which can then place nothing', async () => {
    const stuck = await anAttempt();
    clock.advanceMs(importLifetimeMs);
    const current = await anAttempt();
    let hasPlaced = false;
    const place = () => {
      hasPlaced = true;
      return Promise.resolve();
    };

    expect(await finish(stuck, place)).toEqual({ ok: true, value: 'already-ended' });
    expect(hasPlaced).toBe(false);
    expect(await attempts()).toMatchObject([
      { id: stuck, status: 'failed', reason: 'replaced' },
      { id: current, status: 'running' },
    ]);
  });
});
