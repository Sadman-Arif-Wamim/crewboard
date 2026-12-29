// The backup drill (ADR 0042): seeds a database and real repositories in one Compose stack, backs
// them up with deploy/compose/backup.sh, restores them with restore.sh into a second, fresh
// stack, and checks that nothing was lost. It runs the real scripts against real Postgres and git
// in the worker's image, so it needs Docker: CI provides it.
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { OrgId, ProjectId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { verifyChain } from '../events/chain-verifier.ts';
import { migrate } from '../migrations/runner.ts';
import { createPool, type DatabasePool } from '../pool.ts';
import { testCatalogue } from '../test-support/catalogue.ts';
import { aPopulatedOrganization } from '../test-support/seed.ts';
import { withOrgTransaction } from '../transaction.ts';

const run = promisify(execFile);
const composeDirectory = fileURLToPath(new URL('../../../../deploy/compose/', import.meta.url));
const composeFile = join(composeDirectory, 'compose.yaml');
const reposDirectory = '/var/lib/crewboard/repos';
const eventsPerOrganization = 25;
const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(91));
const events = createEventStore({ clock, ids, catalogue: testCatalogue });

interface Stack {
  readonly project: string;
  readonly port: number;
  readonly owner: DatabasePool;
  readonly app: DatabasePool;
}

const pools: DatabasePool[] = [];
const stacks: Stack[] = [];
let workDirectory: string;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address === null || typeof address === 'string') {
          reject(new Error('No port.'));
        } else {
          resolve(address.port);
        }
      });
    });
  });
}

function environmentOf(project: string, port: number): NodeJS.ProcessEnv {
  return { ...process.env, COMPOSE_PROJECT_NAME: project, CREWBOARD_POSTGRES_PORT: String(port) };
}

async function compose(stack: Pick<Stack, 'project' | 'port'>, ...args: string[]) {
  return run('docker', ['compose', '-f', composeFile, ...args], {
    env: environmentOf(stack.project, stack.port),
    maxBuffer: 64 * 1024 * 1024,
    timeout: 20 * 60_000,
  });
}

async function script(stack: Pick<Stack, 'project' | 'port'>, name: string, ...args: string[]) {
  return run('sh', [join(composeDirectory, name), ...args], {
    env: environmentOf(stack.project, stack.port),
    maxBuffer: 64 * 1024 * 1024,
    timeout: 20 * 60_000,
  });
}

/** Runs a shell script in the worker's image, with the stack's repositories volume. */
async function inRepositories(stack: Pick<Stack, 'project' | 'port'>, commands: string) {
  const { stdout } = await compose(
    stack,
    'run',
    '--rm',
    '--no-deps',
    '-T',
    '--entrypoint',
    'sh',
    'worker',
    '-c',
    commands,
  );
  return stdout;
}

function poolFor(url: string): DatabasePool {
  const pool = createPool({
    connectionString: url,
    applicationName: 'crewboard-backup-drill',
    maxConnections: 4,
    connectTimeoutMs: 10_000,
    onIdleConnectionError: () => undefined,
  });
  pools.push(pool);
  return pool;
}

/** A stack that is nothing but Postgres: a fresh data volume and a fresh repositories volume. */
async function aStack(project: string): Promise<Stack> {
  const port = await freePort();
  await compose({ project, port }, 'up', '--detach', '--wait', 'postgres');
  const url = (user: string, password: string) =>
    `postgres://${user}:${password}@127.0.0.1:${String(port)}/crewboard`;
  const stack = {
    project,
    port,
    owner: poolFor(url('postgres', 'dev-only-postgres-password')),
    app: poolFor(url('crewboard_app', 'dev-only-app-password')),
  };
  stacks.push(stack);
  return stack;
}

function repositoryPath(repository: { orgId: OrgId; projectId: ProjectId }): string {
  return `${reposDirectory}/${repository.orgId}/${repository.projectId}.git`;
}

/** A bare repository of the project with two commits and two branches; returns the newest commit. */
async function aRepository(stack: Stack, orgId: OrgId, projectId: ProjectId): Promise<string> {
  const path = `${reposDirectory}/${orgId}/${projectId}.git`;
  const output = await inRepositories(
    stack,
    `set -eu
     mkdir -p '${reposDirectory}/${orgId}'
     git init --bare --quiet --template= --initial-branch=main '${path}'
     export GIT_AUTHOR_NAME=example GIT_AUTHOR_EMAIL=example@example.com
     export GIT_COMMITTER_NAME=example GIT_COMMITTER_EMAIL=example@example.com
     tree=$(git --git-dir='${path}' mktree < /dev/null)
     first=$(git --git-dir='${path}' commit-tree "$tree" -m First)
     second=$(git --git-dir='${path}' commit-tree "$tree" -p "$first" -m Second)
     git --git-dir='${path}' update-ref refs/heads/main "$second"
     git --git-dir='${path}' update-ref refs/heads/crewboard/run-example "$first"
     printf '%s' "$second"`,
  );
  const commit = output.trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error('The test repository did not print a commit ID.');
  }
  return commit;
}

async function anEventIn(stack: Stack, orgId: OrgId): Promise<void> {
  await withOrgTransaction(
    stack.app,
    orgId,
    async (transaction) => {
      const appended = await events.append(transaction, {
        type: 'example.recorded',
        version: 1,
        actor: { kind: 'system', component: 'test' },
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        payload: {},
      });
      if (!appended.ok) {
        throw new Error(appended.error.message);
      }
    },
    { signal: AbortSignal.timeout(10_000) },
  );
}

let source: Stack;
let restored: Stack;
let backupFolder: string;
const organizations: { orgId: OrgId; projectId: ProjectId; mergeCommit: string }[] = [];
/** A repository with no commits, which git refuses to bundle. */
let emptyRepository: { orgId: OrgId; projectId: ProjectId };

beforeAll(async () => {
  workDirectory = await mkdtemp(join(tmpdir(), 'crewboard-drill-'));
  backupFolder = join(workDirectory, 'backup');
  source = await aStack('crewboard-drill-source');
  const migrated = await migrate({ pool: source.owner, signal: AbortSignal.timeout(120_000) });
  if (!migrated.ok) {
    throw new Error(migrated.error.message);
  }
  for (let index = 0; index < 2; index += 1) {
    let mergeCommit = '';
    const { orgId, projectId } = await aPopulatedOrganization(source.owner, ids, {
      mergeCommitFor: async (orgId, projectId) => {
        mergeCommit = await aRepository(source, orgId, projectId);
        return mergeCommit;
      },
    });
    organizations.push({ orgId, projectId, mergeCommit });
    for (let event = 0; event < eventsPerOrganization; event += 1) {
      await anEventIn(source, orgId);
    }
  }
  const [first] = organizations;
  if (first === undefined) {
    throw new Error('Expected a seeded organization.');
  }
  emptyRepository = { orgId: first.orgId, projectId: ProjectId.generate(ids) };
  await inRepositories(
    source,
    `git init --bare --quiet --template= --initial-branch=main '${repositoryPath(emptyRepository)}'`,
  );
  await script(source, 'backup.sh', backupFolder);
  // A fresh stack, as after losing the server: empty data volume, empty repositories volume.
  restored = await aStack('crewboard-drill-restore');
  await script(restored, 'restore.sh', backupFolder);
}, 30 * 60_000);

afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end()));
  for (const stack of stacks) {
    await compose(stack, 'down', '--volumes', '--remove-orphans').catch(() => undefined);
  }
  await rm(workDirectory, { recursive: true, force: true });
}, 5 * 60_000);

async function rows<T extends Record<string, unknown>>(
  pool: DatabasePool,
  sql: string,
): Promise<readonly T[]> {
  return (await pool.query<T>(sql)).rows;
}

describe('restoring a backup into a fresh stack', () => {
  it('verifies every organization’s hash chain', async () => {
    expect(organizations).toHaveLength(2);
    for (const { orgId } of organizations) {
      const verified = await withOrgTransaction(
        restored.app,
        orgId,
        (transaction) => verifyChain(transaction),
        { signal: AbortSignal.timeout(60_000) },
      );
      expect(verified).toMatchObject({ ok: true, value: { seq: eventsPerOrganization } });
    }
    const heads = await rows<{ org_id: string }>(
      restored.owner,
      'SELECT org_id FROM org_event_heads',
    );
    expect(heads.map((head) => OrgId.parse(head.org_id).ok)).toEqual([true, true]);
  });

  it('has the same number of rows in every table', async () => {
    const tables = await rows<{ tablename: string }>(
      source.owner,
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
    );
    expect(tables.length).toBeGreaterThan(20);
    const counts = async (stack: Stack) =>
      Promise.all(
        tables.map(async ({ tablename }) => {
          if (!/^[a-z_]+$/.test(tablename)) {
            throw new Error(`Unexpected table name ${tablename}.`);
          }
          const [row] = await rows<{ count: string }>(
            stack.owner,
            `SELECT count(*) FROM public."${tablename}"`,
          );
          return [tablename, row?.count];
        }),
      );
    const before = await counts(source);
    expect(before.find(([name]) => name === 'events')?.[1]).toBe(String(2 * eventsPerOrganization));
    expect(await counts(restored)).toEqual(before);
  });

  it('keeps every ticket’s number, and counts on from the last', async () => {
    const numbers = (stack: Stack) =>
      rows<{ number: number }>(stack.owner, 'SELECT id, number FROM tickets ORDER BY id');
    const before = await numbers(source);
    expect(before.length).toBeGreaterThan(0);
    expect(before.every(({ number }) => number >= 1)).toBe(true);
    expect(await numbers(restored)).toEqual(before);
    const counters = (stack: Stack) =>
      rows(stack.owner, 'SELECT id, last_ticket_number FROM projects ORDER BY id');
    expect(await counters(restored)).toEqual(await counters(source));
  });

  it('has each organization’s latest event, with the same hash', async () => {
    const latest = (stack: Stack) =>
      rows(
        stack.owner,
        `SELECT DISTINCT ON (org_id) org_id, seq, encode(prev_hash, 'hex') AS prev_hash,
           encode(hash, 'hex') AS hash
         FROM events ORDER BY org_id, seq DESC`,
      );
    const heads = (stack: Stack) =>
      rows(
        stack.owner,
        `SELECT org_id, last_seq, encode(last_hash, 'hex') AS last_hash
         FROM org_event_heads ORDER BY org_id`,
      );
    const before = await latest(source);
    expect(before).toHaveLength(2);
    expect(await latest(restored)).toEqual(before);
    expect(await heads(restored)).toEqual(await heads(source));
  });

  it('records the same migrations, so the migrate job has nothing to do', async () => {
    const applied = (stack: Stack) =>
      rows(stack.owner, 'SELECT version, name, checksum FROM schema_migrations ORDER BY version');
    expect(await applied(restored)).toEqual(await applied(source));
    const again = await migrate({ pool: restored.owner, signal: AbortSignal.timeout(60_000) });
    expect(again).toEqual({ ok: true, value: [] });
  });

  it('keeps the worker’s role able to do what crewboard_app can, and to prune progress', async () => {
    const [role] = await rows<{ member: boolean; prune: boolean; app_prune: boolean }>(
      restored.owner,
      `SELECT pg_has_role('crewboard_worker', 'crewboard_app', 'USAGE') AS member,
         has_function_privilege('crewboard_worker', 'public.crewboard_delete_old_run_progress(timestamptz, timestamptz, integer)', 'EXECUTE') AS prune,
         has_function_privilege('crewboard_app', 'public.crewboard_delete_old_run_progress(timestamptz, timestamptz, integer)', 'EXECUTE') AS app_prune`,
    );
    expect(role).toEqual({ member: true, prune: true, app_prune: false });
  });

  it('has every merge commit the database records, in the restored repositories', async () => {
    const merges = await rows<{ org_id: string; project_id: string; merge_commit: string }>(
      restored.owner,
      `SELECT org_id, project_id, merge_commit FROM ticket_merges
       WHERE merge_commit IS NOT NULL ORDER BY org_id`,
    );
    expect(merges).toHaveLength(2);
    for (const merge of merges) {
      expect(merge.merge_commit).toMatch(/^[0-9a-f]{40}$/);
      const expected = organizations.find(({ orgId }) => orgId === merge.org_id);
      expect(merge.merge_commit).toBe(expected?.mergeCommit);
      // Exits with an error, failing the test, if the commit is not in the repository.
      await inRepositories(
        restored,
        `git --git-dir='${reposDirectory}/${merge.org_id}/${merge.project_id}.git' cat-file -e '${merge.merge_commit}^{commit}'`,
      );
    }
  });

  it('has every branch of every repository, at the same commit', async () => {
    const refs = (stack: Stack) =>
      inRepositories(
        stack,
        `for repository in ${reposDirectory}/*/*.git; do echo "$repository"; git --git-dir="$repository" for-each-ref; done`,
      );
    const before = await refs(source);
    expect(
      before.split('\n').filter((line) => line.includes('refs/heads/crewboard/run-example')),
    ).toHaveLength(2);
    expect(await refs(restored)).toBe(before);
  });

  it('restores a repository with no commits as an empty repository', async () => {
    const path = repositoryPath(emptyRepository);
    const state = (stack: Stack) =>
      inRepositories(
        stack,
        `git --git-dir='${path}' rev-parse --is-bare-repository && git --git-dir='${path}' for-each-ref | wc -l && git --git-dir='${path}' symbolic-ref HEAD`,
      );
    expect((await state(source)).split('\n').map((line) => line.trim())).toEqual([
      'true',
      '0',
      'refs/heads/main',
      '',
    ]);
    expect(await state(restored)).toBe(await state(source));
    const listing = await inRepositories(restored, `ls -d ${reposDirectory}/*/*.git | wc -l`);
    expect(listing.trim()).toBe('3');
  });

  it('refuses to restore into a database that already has tables', async () => {
    await expect(script(restored, 'restore.sh', backupFolder)).rejects.toThrow(/not empty/);
  });

  it('refuses to back up into a folder that exists', async () => {
    await expect(script(source, 'backup.sh', backupFolder)).rejects.toThrow(/already exists/);
  });
});
