import type { ProjectReader } from '@crewboard/app';
import {
  decideCreateProject,
  emptyStartingPoint,
  eventCatalogue,
  parseProjectKey,
  parseProjectName,
  type StartingPoint,
} from '@crewboard/domain';
import { ProjectId, type OrgId, type UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { stringField } from '../rows.ts';
import { anImport, anImportedProject, anOrganization, aUser } from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { queryRunnerOf, withOrgTransaction } from '../transaction.ts';
import {
  createProjectReader,
  firstPageSql,
  latestImportsSql,
  nextPageSql,
} from './project-reader.ts';
import { projectStoreIn } from './project-store.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(24));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const signal = () => AbortSignal.timeout(10_000);

let postgres: TestPostgres;
let reader: ProjectReader;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
  reader = createProjectReader({ pool: postgres.app, eventStore });
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

/** Creates a project through the store, with its event, as the create route does. */
async function create(
  orgId: OrgId,
  createdBy: UserId,
  key: string,
  startingPoint: StartingPoint = emptyStartingPoint,
) {
  const parsedKey = parseProjectKey(key);
  const name = parseProjectName(`Example Project ${key}`);
  if (!parsedKey.ok || !name.ok) {
    throw new Error('Expected a valid key and name.');
  }
  const decision = decideCreateProject(
    { clock, ids },
    { orgId, key: parsedKey.value, name: name.value, startingPoint, createdBy },
  );
  const created = await withOrgTransaction(
    postgres.app,
    orgId,
    (transaction) => projectStoreIn(transaction, eventStore).create(decision, traceId),
    { signal: signal() },
  );
  if (!created.ok) {
    throw new Error('Expected the project to be created.');
  }
  return decision.project;
}

async function anOrganizationWithProjects(count: number) {
  const orgId = await anOrganization(postgres.owner, ids);
  const userId = await aUser(postgres.owner, ids);
  const projects = [];
  for (let index = 0; index < count; index += 1) {
    projects.push(await create(orgId, userId, `P${String(index)}`));
  }
  return {
    orgId,
    userId,
    projects: projects.toSorted((left, right) => (left.id < right.id ? -1 : 1)),
  };
}

describe('createProjectReader', () => {
  it('reads a page in id order, with the organization’s latest event seq', async () => {
    const { orgId, projects } = await anOrganizationWithProjects(3);
    const page = await reader.list(orgId, { afterId: undefined, limit: 2 }, signal());
    expect(page).toEqual({
      projects: projects.slice(0, 2),
      readyRepositories: new Set(),
      latestImports: new Map(),
      eventSeq: 3,
    });
  });

  it('says which projects have a ready repository', async () => {
    const { orgId, projects } = await anOrganizationWithProjects(2);
    const [ready, settingUp] = projects;
    await postgres.owner.query(
      `INSERT INTO project_repositories (project_id, org_id, initial_commit, ready_at)
       VALUES ($1, $2, '3b18e512dba79e4c8300dd08aeb37f8e728b8dad', now())`,
      [ready?.id, orgId],
    );
    const page = await reader.list(orgId, { afterId: undefined, limit: 10 }, signal());
    expect(page.projects.map((project) => project.id)).toEqual([ready?.id, settingUp?.id]);
    expect(page.readyRepositories).toEqual(new Set([ready?.id]));
  });

  it('reads each project’s starting point', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const userId = await aUser(postgres.owner, ids);
    const seeded = await create(orgId, userId, 'SEEDED', { kind: 'seed', seed: 'node-starter' });
    const empty = await create(orgId, userId, 'EMPTY');
    const page = await reader.list(orgId, { afterId: undefined, limit: 10 }, signal());
    expect(new Map(page.projects.map((project) => [project.id, project.startingPoint]))).toEqual(
      new Map([
        [seeded.id, { kind: 'seed', seed: 'node-starter' }],
        [empty.id, { kind: 'empty' }],
      ]),
    );
  });

  it('reads the latest import of each imported project, and says which have had none', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const requestedBy = await aUser(postgres.owner, ids);
    const tried = await anImportedProject(postgres.owner, ids, orgId, 'TRIED');
    const untried = await anImportedProject(postgres.owner, ids, orgId, 'UNTRIED');
    const attempt = { orgId, projectId: tried, requestedBy };
    const failed = await anImport(postgres.owner, ids, { ...attempt, reason: 'damaged' });
    clock.advanceMs(1_000);
    const running = await anImport(postgres.owner, ids, attempt);
    const url = 'https://git.example.com/project';
    const cloned = await anImportedProject(postgres.owner, ids, orgId, 'CLONED');
    await anImport(postgres.owner, ids, { ...attempt, projectId: cloned, url });
    expect(running > failed).toBe(true);

    const page = await reader.list(orgId, { afterId: undefined, limit: 10 }, signal());
    expect(new Set(page.projects.map((project) => project.startingPoint.kind))).toEqual(
      new Set(['import']),
    );
    expect(page.latestImports.has(untried)).toBe(false);
    expect(page.latestImports.get(cloned)).toMatchObject({
      ...{ source: 'url', url: { host: 'git.example.com', path: '/project' } },
    });
    expect(page.latestImports.get(tried)).toMatchObject({
      ...attempt,
      id: running,
      status: 'running',
      phase: 'queued',
      ...{ source: 'bundle', bytes: 1024 },
    });
  });

  it('reads the page after a project', async () => {
    const { orgId, projects } = await anOrganizationWithProjects(3);
    const page = await reader.list(orgId, { afterId: projects[0]?.id, limit: 10 }, signal());
    expect(page.projects).toEqual(projects.slice(1));
  });

  it('reads nothing, at seq 0, for an organization with no events', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    await expect(reader.list(orgId, { afterId: undefined, limit: 10 }, signal())).resolves.toEqual({
      projects: [],
      readyRepositories: new Set(),
      latestImports: new Map(),
      eventSeq: 0,
    });
  });

  it('never shows another organization’s projects, even after one of its IDs', async () => {
    const mine = await anOrganizationWithProjects(2);
    const theirs = await anOrganizationWithProjects(2);
    const first = await reader.list(mine.orgId, { afterId: undefined, limit: 100 }, signal());
    const afterTheirs = await reader.list(
      mine.orgId,
      { afterId: theirs.projects[0]?.id, limit: 100 },
      signal(),
    );
    expect(first.projects).toEqual(mine.projects);
    // Their ID only moves where my list starts; it never reaches into their organization.
    const theirFirst = theirs.projects[0]?.id ?? '';
    expect(afterTheirs.projects).toEqual(
      mine.projects.filter((project) => project.id > theirFirst),
    );
  });

  it('reads from one snapshot, so a project committed during the read is in neither part', async () => {
    const { orgId, userId } = await anOrganizationWithProjects(1);
    const seen = await withOrgTransaction(
      postgres.app,
      orgId,
      async (transaction) => {
        const seq = await eventStore.lastSeq(transaction);
        await create(orgId, userId, 'LATE');
        const rows = await queryRunnerOf(transaction).query(firstPageSql, [orgId, 100]);
        return { seq, count: rows.rows.length, seqAfter: await eventStore.lastSeq(transaction) };
      },
      { signal: signal(), access: 'snapshot' },
    );
    expect(seen).toEqual({ seq: 1, count: 1, seqAfter: 1 });
  });

  it('cannot write inside its snapshot', async () => {
    const { orgId } = await anOrganizationWithProjects(1);
    await expect(
      withOrgTransaction(
        postgres.app,
        orgId,
        (transaction) => queryRunnerOf(transaction).query("UPDATE projects SET name = 'x'", []),
        { signal: signal(), access: 'snapshot' },
      ),
    ).rejects.toThrow(/read-only transaction/);
  });

  it('rejects when its signal has aborted', async () => {
    const { orgId } = await anOrganizationWithProjects(1);
    await expect(
      reader.list(
        orgId,
        { afterId: undefined, limit: 10 },
        AbortSignal.abort(new Error('the request ended')),
      ),
    ).rejects.toThrow('the request ended');
  });

  it('prints the plans of its page queries, for the pull request, and uses the index', async () => {
    // Enough rows in two organizations that the planner prefers the (org_id, id) index.
    const orgIds = [
      await anOrganization(postgres.owner, ids),
      await anOrganization(postgres.owner, ids),
    ];
    for (const orgId of orgIds) {
      const projectIds = Array.from({ length: 1_000 }, () => ProjectId.generate(ids));
      await postgres.owner.query(
        `INSERT INTO projects (id, org_id, key, name)
         SELECT id, $1, 'P' || ordinality, 'Example Project'
         FROM unnest($2::uuid[]) WITH ORDINALITY AS seeded (id, ordinality)`,
        [orgId, projectIds],
      );
    }
    await postgres.owner.query('ANALYZE projects');
    const orgId = orgIds[0];
    if (orgId === undefined) {
      throw new Error('Expected an organization.');
    }
    const middle = await postgres.owner.query(
      'SELECT id FROM projects WHERE org_id = $1 ORDER BY id OFFSET 500 LIMIT 1',
      [orgId],
    );
    const afterId = stringField(middle.rows[0], 'id');

    const explain = (sql: string, values: readonly unknown[]) =>
      withOrgTransaction(
        postgres.app,
        orgId,
        async (transaction) => {
          const plan = await queryRunnerOf(transaction).query(
            `EXPLAIN (ANALYZE, BUFFERS) ${sql}`,
            values,
          );
          return plan.rows.map((row) => stringField(row, 'QUERY PLAN'));
        },
        { signal: signal(), access: 'snapshot' },
      );
    const first = await explain(firstPageSql, [orgId, 51]);
    const next = await explain(nextPageSql, [orgId, afterId, 51]);
    process.stdout.write(
      `\n--- EXPLAIN (ANALYZE, BUFFERS) of the first page of projects, as crewboard_app, limit 51 ---\n${first.join('\n')}\n` +
        `--- EXPLAIN (ANALYZE, BUFFERS) of a later page of projects, as crewboard_app, limit 51 ---\n${next.join('\n')}\n---\n`,
    );
    for (const plan of [first, next]) {
      expect(plan.join('\n')).toContain('projects_org_id_id_key');
      expect(plan.join('\n')).not.toContain('Seq Scan');
    }

    // Twenty attempts at each of the organization's projects, so a wrong plan would read many.
    const requestedBy = await aUser(postgres.owner, ids);
    const imported = await postgres.owner.query(
      'SELECT id FROM projects WHERE org_id = $1 ORDER BY id LIMIT 50',
      [orgId],
    );
    const projectIds = imported.rows.map((row) => stringField(row, 'id'));
    for (const id of projectIds) {
      const projectId = ProjectId.parse(id);
      if (!projectId.ok) {
        throw new Error('Expected a project ID.');
      }
      for (let index = 0; index < 20; index += 1) {
        const attempt = { orgId, projectId: projectId.value, requestedBy };
        await anImport(postgres.owner, ids, { ...attempt, reason: 'damaged' });
      }
    }
    await postgres.owner.query('ANALYZE project_imports');
    const latest = await explain(latestImportsSql, [orgId, projectIds]);
    process.stdout.write(
      `\n--- EXPLAIN (ANALYZE, BUFFERS) of the latest import of 50 projects, as crewboard_app ---\n${latest.join('\n')}\n---\n`,
    );
    expect(latest.join('\n')).toContain('project_imports_org_id_project_id_id_idx');
  });
});
