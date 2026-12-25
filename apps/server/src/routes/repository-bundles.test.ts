// Uploading a repository to import and downloading one, over in-memory projects. What the bundles
// hold is tested with real git, in repositories/exports.int.test.ts and in the worker.
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { runNotFound, type RunSnapshot } from '@crewboard/app';
import {
  createInMemoryIdentityStore,
  createInMemoryImportStore,
  createInMemoryProjectReader,
  createInMemoryProjectStore,
  createInMemoryRepositoryReader,
  createRecordingTracer,
  type InMemoryIdentityStore,
  type InMemoryProjectStore,
} from '@crewboard/app/testing';
import {
  parseCommitId,
  parseOrganizationName,
  queueStageJob,
  startSession,
} from '@crewboard/domain';
import { importUploadPath } from '@crewboard/git';
import {
  BriefId,
  err,
  ImportId,
  ok,
  OrgId,
  PasskeyId,
  ProjectId,
  RunId,
  TicketId,
  UserId,
} from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sessionCookieName } from '../auth/cookies.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableStageJobDeps,
  unavailableTicketDeps,
} from '../auth/unavailable.ts';
import type { ExportBuild, ExportRequest } from '../repositories/exports.ts';
import { createImportUploads } from '../repositories/import-uploads.ts';
import { buildServer } from '../server.ts';
import { inMemoryIdempotentWrites } from '../test-support/writes.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const random = createSeededRandom(57);
const ids = createSeededIdGenerator(clock, random);
const origin = 'http://localhost:5173';
const commit = 'c0ffee'.padEnd(40, '0');
/** The header of a bundle of main; the server reads no further. */
const bundle = `# v2 git bundle\n${commit} HEAD\n${commit} refs/heads/main\n\nPACK example`;

let server: FastifyInstance;
let identities: InMemoryIdentityStore;
let projects: InMemoryProjectStore;
let folder: string;
let member: { readonly orgId: OrgId; readonly cookie: string };
let run: RunSnapshot | undefined;
let nextBuild: Exclude<ExportBuild['kind'], 'built'> | 'built';
let builds: ExportRequest[];

/** A person signed in to a new organization they are a member of. */
function aMember() {
  const orgId = OrgId.generate(ids);
  const userId = UserId.generate(ids);
  const started = startSession(
    { clock, ids, random },
    { userId, passkeyId: PasskeyId.generate(ids) },
  );
  identities.state.sessions.set(Buffer.from(started.token).toString('hex'), {
    session: started.session,
    revokedAtEpochMs: null,
  });
  const name = parseOrganizationName('Example Org');
  if (!name.ok) {
    throw new Error('Expected a valid organization name.');
  }
  identities.addMembership(orgId, name.value, userId, 'member');
  return { orgId, cookie: Buffer.from(started.token).toString('base64url') };
}

beforeEach(async () => {
  identities = createInMemoryIdentityStore();
  projects = createInMemoryProjectStore();
  folder = await mkdtemp(join(tmpdir(), 'crewboard-repository-bundles-'));
  member = aMember();
  run = undefined;
  nextBuild = 'built';
  builds = [];
  server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () => Promise.resolve(),
      auth: {
        ...unavailableAuthDeps(),
        ...{ clock, ids, identityStore: identities, tracer: createRecordingTracer() },
        idempotentWrites: inMemoryIdempotentWrites(),
      },
      feed: unavailableFeedDeps(),
      projects: {
        ...unavailableProjectDeps(),
        projectStoreIn: () => projects,
        projectReader: createInMemoryProjectReader(projects),
        importStoreIn: ({ orgId }) => createInMemoryImportStore(projects, orgId),
        importUploads: createImportUploads({ reposDir: folder }),
        maxImportBytes: 1_000,
        repositoryReader: createInMemoryRepositoryReader(projects),
        exporter: {
          build: async (request) => {
            builds.push(request);
            if (nextBuild !== 'built') {
              return { kind: nextBuild };
            }
            const path = join(folder, 'built.bundle');
            await writeFile(path, bundle);
            const dispose = () => rm(path, { force: true });
            return { kind: 'built', bundle: { path, sizeBytes: bundle.length, dispose } };
          },
        },
      },
      runners: unavailableRunnerDeps(),
      stageJobs: {
        ...unavailableStageJobDeps(),
        runReader: {
          ...unavailableStageJobDeps().runReader,
          read: () => Promise.resolve(run === undefined ? err(runNotFound) : ok(run)),
        },
      },
      tickets: unavailableTicketDeps(),
    },
  );
});

afterEach(async () => {
  await server.close();
  await rm(folder, { recursive: true, force: true });
});

let keys = 0;
const nextKey = () => `"example-key-${String((keys += 1))}"`;
const headers = () => ({ origin, cookie: `${sessionCookieName}=${member.cookie}` });

async function aProject(payload: object = { import: true }): Promise<ProjectId> {
  const response = await server.inject({
    ...{ method: 'POST', url: `/v1/orgs/${member.orgId}/projects` },
    headers: { ...headers(), 'idempotency-key': nextKey() },
    payload: { name: 'Example Project', key: 'CREW', ...payload },
  });
  expect(response.statusCode).toBe(201);
  const id = ProjectId.parse(response.json<{ id: string }>().id);
  if (!id.ok) {
    throw new Error('Expected a project ID.');
  }
  return id.value;
}

const upload = (
  projectId: string,
  body: string | NodeJS.ReadableStream = bundle,
  options: { readonly key?: string; readonly orgId?: string } = {},
) =>
  server.inject({
    method: 'POST',
    url: `/v1/orgs/${options.orgId ?? member.orgId}/projects/${projectId}/imports/bundle`,
    headers: {
      ...headers(),
      'content-type': 'application/x-git-bundle',
      'idempotency-key': options.key ?? nextKey(),
    },
    payload: body,
  });
const importOf = async () => {
  const listed = await server.inject({
    ...{ method: 'GET', url: `/v1/orgs/${member.orgId}/projects`, headers: headers() },
  });
  return listed.json<{ items: { import: unknown }[] }>().items[0]?.import;
};
/** Every file saved for the organization's uploads. */
const saved = () => readdir(join(folder, '.uploads', member.orgId)).catch(() => []);

describe('POST …/imports/bundle', () => {
  it('hands the file to the worker and starts the import, once per key', async () => {
    const projectId = await aProject();
    expect(await importOf()).toEqual({ max_bytes: 1_000, attempt: null });

    const response = await upload(projectId, bundle, { key: '"example-import"' });
    expect(response.statusCode).toBe(202);
    const attempt = response.json<{ id: string }>();
    expect(attempt).toMatchObject({
      ...{ status: 'running', bytes: bundle.length, reason: null, message: null, ended_at: null },
    });
    expect(response.headers['crewboard-event-seq']).toBe('2');
    const importId = ImportId.parse(attempt.id);
    if (!importId.ok) {
      throw new Error('Expected an import ID.');
    }
    const path = importUploadPath(folder, member.orgId, importId.value);
    expect(await readFile(path, 'utf8')).toBe(bundle);
    expect(await importOf()).toEqual({ max_bytes: 1_000, attempt });

    const again = await upload(projectId, bundle, { key: '"example-import"' });
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json()).toEqual(attempt);
    expect(projects.imports.size).toBe(1);
    await expect.poll(saved).toHaveLength(1);
  });

  it('says why the last import failed, in words', async () => {
    const projectId = await aProject();
    await upload(projectId);
    for (const [id, attempt] of projects.imports) {
      projects.imports.set(id, {
        ...attempt,
        ...{ status: 'failed', reason: 'server_fault', endedAtEpochMs: clock.nowEpochMs() },
      });
    }
    expect(await importOf()).toMatchObject({
      attempt: {
        ...{ status: 'failed', phase: null, reason: 'server_fault' },
        message: expect.any(String) as unknown,
      },
    });
    expect((await upload(projectId)).statusCode).toBe(202);
  });

  it('refuses a file that is no bundle, or needs commits it does not hold', async () => {
    const projectId = await aProject();
    const needsMore = bundle.replace('\n', `\n-${commit} example\n`);
    for (const body of ['not a bundle', needsMore]) {
      const response = await upload(projectId, body);
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ code: 'ImportRefused' });
    }
    expect(projects.imports.size).toBe(0);
    await expect.poll(saved).toEqual([]);
  });

  it('refuses a file over the limit', async () => {
    const response = await upload(await aProject(), 'x'.repeat(1_001));
    expect(response.statusCode).toBe(413);
    expect(await saved()).toEqual([]);
  });

  it('refuses a second import, and one of a project that starts another way', async () => {
    const projectId = await aProject();
    await upload(projectId);
    const second = await upload(projectId);
    expect([second.statusCode, second.json<{ code: string }>().code]).toEqual([
      409,
      'ImportInProgress',
    ]);
    const plain = await upload(await aProject({ import: false, key: 'PLAIN' }));
    expect([plain.statusCode, plain.json<{ code: string }>().code]).toEqual([
      409,
      'ProjectNotImported',
    ]);
  });

  it('answers an unknown project and another organization before reading the file', async () => {
    const projectId = await aProject();
    expect((await upload(ProjectId.generate(ids))).statusCode).toBe(404);
    const other = await upload(projectId, bundle, { orgId: aMember().orgId });
    expect(other.statusCode).toBe(403);
    expect(await readdir(folder)).toEqual([]);
  });

  it('takes one upload at a time from an organization', async () => {
    const projectId = await aProject();
    const slow = new PassThrough();
    slow.write(bundle);
    const first = upload(projectId, slow);
    await expect.poll(saved).toHaveLength(1);
    const second = await upload(projectId);
    expect(second.statusCode).toBe(503);
    expect(second.headers['retry-after']).toBe('30');
    expect(second.json()).toMatchObject({ code: 'ImportUploadsBusy' });
    slow.end();
    expect((await first).statusCode).toBe(202);
    // The place is free again: this one is refused for the import that runs.
    expect((await upload(projectId)).statusCode).toBe(409);
  });

  it('does not create a project with both a seed and an import', async () => {
    const response = await server.inject({
      ...{ method: 'POST', url: `/v1/orgs/${member.orgId}/projects` },
      headers: { ...headers(), 'idempotency-key': nextKey() },
      payload: { name: 'Example', key: 'CREW', seed: 'node-starter', import: true },
    });
    expect(response.statusCode).toBe(400);
    expect(projects.projects).toEqual([]);
  });
});

const download = (path: string, orgId: string = member.orgId) =>
  server.inject({ method: 'GET', url: `/v1/orgs/${orgId}/${path}/bundle`, headers: headers() });

describe('GET …/projects/{project_id}/bundle', () => {
  it('sends main as a file named after the project, and keeps no copy', async () => {
    const projectId = await aProject({});
    projects.readyRepositories.add(projectId);
    const response = await download(`projects/${projectId}`);
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(bundle);
    expect(response.headers).toMatchObject({
      'content-type': 'application/x-git-bundle',
      'content-disposition': 'attachment; filename="crew.bundle"',
      'content-length': String(bundle.length),
      'cache-control': 'no-store',
    });
    expect(builds).toEqual([{ orgId: member.orgId, projectId, runBranch: null }]);
    await expect.poll(() => readdir(folder)).toEqual([]);
  });

  it('refuses before the repository is ready, and outside the organization', async () => {
    const projectId = await aProject();
    const early = await download(`projects/${projectId}`);
    expect([early.statusCode, early.json<{ code: string }>().code]).toEqual([
      409,
      'RepositoryNotReady',
    ]);
    expect((await download(`projects/${ProjectId.generate(ids)}`)).statusCode).toBe(404);
    expect((await download('projects/not-an-id')).statusCode).toBe(404);
    expect((await download(`projects/${projectId}`, aMember().orgId)).statusCode).toBe(403);
    expect(builds).toEqual([]);
  });

  it.each([
    ['busy', 'ExportBusy'],
    ['timed-out', 'ExportTimedOut'],
  ] as const)('asks to try again when the build is %s', async (kind, code) => {
    const projectId = await aProject({});
    projects.readyRepositories.add(projectId);
    nextBuild = kind;
    const response = await download(`projects/${projectId}`);
    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('15');
    expect(response.json()).toMatchObject({ code });
  });
});

describe('GET …/runs/{run_id}/bundle', () => {
  function aRun(subject: RunSnapshot['subject']): RunSnapshot {
    const baseCommit = parseCommitId(commit);
    if (!baseCommit.ok) {
      throw new Error('Expected a commit ID.');
    }
    const work = { projectId: ProjectId.generate(ids), runId: RunId.generate(ids), subject };
    const { job } = queueStageJob(
      { clock, ids },
      {
        ...{ ...work, orgId: member.orgId, stage: 'example', role: 'builder' },
        ...{ baseCommit: baseCommit.value, baseRunId: null },
      },
      undefined,
    );
    const facts = { leasedAtEpochMs: null, progressPrunedAtEpochMs: null, traceId: null };
    const limits = { timeMinutes: 60, steps: 300, outputMib: 64 };
    return {
      ...{ ...work, runnerNames: new Map(), eventSeq: 1 },
      jobs: [{ job, ...facts, waitingFor: null, limits }],
    };
  }

  it('sends the branch of the run', async () => {
    const ticketId = TicketId.generate(ids);
    run = aRun({ kind: 'ticket', ticketId });
    const response = await download(`runs/${run.runId}`);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-disposition']).toBe(
      `attachment; filename="run-${run.runId}.bundle"`,
    );
    expect(builds).toEqual([
      {
        orgId: member.orgId,
        projectId: run.projectId,
        runBranch: `crewboard/${ticketId}/${run.runId}`,
      },
    ]);
  });

  it('says so when the run has no work, or does not exist', async () => {
    expect((await download(`runs/${RunId.generate(ids)}`)).json()).toMatchObject({
      ...{ status: 404, code: 'RunNotFound' },
    });
    run = aRun({ kind: 'brief', briefId: BriefId.generate(ids) });
    const planner = await download(`runs/${run.runId}`);
    expect(planner.json()).toMatchObject({ status: 404, code: 'RunHasNoWork' });
    expect(builds).toEqual([]);
    run = aRun({ kind: 'ticket', ticketId: TicketId.generate(ids) });
    nextBuild = 'no-branch';
    const unchanged = await download(`runs/${run.runId}`);
    expect(unchanged.json()).toMatchObject({ status: 404, code: 'RunHasNoWork' });
  });
});
