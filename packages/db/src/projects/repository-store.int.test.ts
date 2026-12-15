import {
  decideCreateProject,
  decideRepositoryReady,
  emptyStartingPoint,
  eventCatalogue,
  parseCommitId,
  parseProjectKey,
  parseProjectName,
  type StartingPoint,
} from '@crewboard/domain';
import { ProjectId, type OrgId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { anOrganization, aUser } from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { queryRunnerOf, withOrgTransaction } from '../transaction.ts';
import { projectStoreIn } from './project-store.ts';
import { repositoryStoreIn } from './repository-store.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(43));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const projectTraceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const commit = '3b18e512dba79e4c8300dd08aeb37f8e728b8dad';
const options = () => ({ signal: AbortSignal.timeout(10_000) });

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

/** An organization with one project, created through the project store with its event. */
async function aProject(
  startingPoint: StartingPoint = emptyStartingPoint,
): Promise<{ orgId: OrgId; projectId: ProjectId }> {
  const orgId = await anOrganization(postgres.owner, ids);
  const createdBy = await aUser(postgres.owner, ids);
  const key = parseProjectKey('CREW');
  const name = parseProjectName('Example Project');
  if (!key.ok || !name.ok) {
    throw new Error('Expected a valid key and name.');
  }
  const decision = decideCreateProject(
    { clock, ids },
    { orgId, key: key.value, name: name.value, startingPoint, createdBy },
  );
  await withOrgTransaction(
    postgres.app,
    orgId,
    (transaction) => projectStoreIn(transaction, eventStore).create(decision, projectTraceId),
    options(),
  );
  return { orgId, projectId: decision.project.id };
}

function aDecision(orgId: OrgId, projectId: ProjectId, initialCommit = commit) {
  const parsed = parseCommitId(initialCommit);
  if (!parsed.ok) {
    throw new Error('Expected a valid commit ID.');
  }
  return decideRepositoryReady({ clock }, { orgId, projectId, initialCommit: parsed.value });
}

/** Records the repository in its own transaction of `inOrg`, as the worker's activity will. */
function record(inOrg: OrgId, decision: ReturnType<typeof aDecision>) {
  return withOrgTransaction(
    postgres.app,
    inOrg,
    (transaction) => repositoryStoreIn(transaction, eventStore).record(decision, projectTraceId),
    options(),
  );
}

function startingPointOf(inOrg: OrgId, projectId: ProjectId) {
  return withOrgTransaction(
    postgres.app,
    inOrg,
    (transaction) => repositoryStoreIn(transaction, eventStore).startingPointOf(projectId),
    options(),
  );
}

/** What crewboard_app sees of the organization's repositories and events. */
function seenBy(orgId: OrgId) {
  return withOrgTransaction(
    postgres.app,
    orgId,
    async (transaction) => {
      const runner = queryRunnerOf(transaction);
      const repositories = await runner.query(
        'SELECT project_id, initial_commit FROM project_repositories',
        [],
      );
      const events = await runner.query(
        'SELECT seq, type, actor, trace_id, payload FROM events ORDER BY seq',
        [],
      );
      return { repositories: repositories.rows, events: events.rows };
    },
    options(),
  );
}

describe('repositoryStoreIn', () => {
  it('records the repository and appends repository.ready as the worker', async () => {
    const { orgId, projectId } = await aProject();
    expect(await record(orgId, aDecision(orgId, projectId))).toEqual({
      ok: true,
      value: { kind: 'recorded', eventSeq: 2 },
    });

    const seen = await seenBy(orgId);
    expect(seen.repositories).toEqual([{ project_id: projectId, initial_commit: commit }]);
    expect(seen.events.at(-1)).toEqual({
      seq: '2',
      type: 'repository.ready',
      actor: { kind: 'system', component: 'worker' },
      trace_id: projectTraceId,
      payload: { org_id: orgId, project_id: projectId, initial_commit: commit },
    });
  });

  it('appends nothing the second time, and returns what was recorded first', async () => {
    const { orgId, projectId } = await aProject();
    const first = aDecision(orgId, projectId);
    await record(orgId, first);
    clock.advanceMs(60_000);

    expect(await record(orgId, aDecision(orgId, projectId))).toEqual({
      ok: true,
      value: { kind: 'already-recorded', repository: first.repository },
    });
    expect((await seenBy(orgId)).events).toHaveLength(2);
  });

  it('appends the event once when two records of a project run at the same time', async () => {
    const { orgId, projectId } = await aProject();
    const outcomes = await Promise.all([
      record(orgId, aDecision(orgId, projectId)),
      record(orgId, aDecision(orgId, projectId)),
    ]);
    expect(outcomes.map((outcome) => outcome.ok && outcome.value.kind).sort()).toEqual([
      'already-recorded',
      'recorded',
    ]);
    expect((await seenBy(orgId)).events).toEqual([
      expect.objectContaining({ type: 'project.created' }),
      expect.objectContaining({ type: 'repository.ready' }),
    ]);
  });

  it('refuses a project the organization does not have, and leaves the transaction usable', async () => {
    const { orgId } = await aProject();
    const outcome = await withOrgTransaction(
      postgres.app,
      orgId,
      async (transaction) => {
        const refused = await repositoryStoreIn(transaction, eventStore).record(
          aDecision(orgId, ProjectId.generate(ids)),
          projectTraceId,
        );
        const stillUsable = await queryRunnerOf(transaction).query('SELECT 1 AS one', []);
        return { refused, stillUsable: stillUsable.rows };
      },
      options(),
    );
    expect(outcome).toEqual({
      refused: {
        ok: false,
        error: expect.objectContaining({ code: 'ProjectNotFound' }) as unknown,
      },
      stillUsable: [{ one: 1 }],
    });
    expect((await seenBy(orgId)).events).toHaveLength(1);
  });

  it('never records a repository for another organization’s project', async () => {
    const theirs = await aProject();
    const mine = await anOrganization(postgres.owner, ids);
    expect(await record(mine, aDecision(mine, theirs.projectId))).toMatchObject({
      ok: false,
      error: { code: 'ProjectNotFound' },
    });
    expect((await seenBy(theirs.orgId)).repositories).toEqual([]);
  });

  it('leaves the database refusing a malformed commit ID', async () => {
    const { orgId, projectId } = await aProject();
    await expect(
      postgres.owner.query(
        'INSERT INTO project_repositories (project_id, org_id, initial_commit, ready_at) VALUES ($1, $2, $3, now())',
        [projectId, orgId, commit.toUpperCase()],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('never lets the application change or remove a recorded repository', async () => {
    const { orgId, projectId } = await aProject();
    await record(orgId, aDecision(orgId, projectId));
    for (const sql of [
      "UPDATE project_repositories SET initial_commit = repeat('0', 40)",
      'DELETE FROM project_repositories',
    ]) {
      await expect(
        withOrgTransaction(
          postgres.app,
          orgId,
          (transaction) => queryRunnerOf(transaction).query(sql, []),
          options(),
        ),
      ).rejects.toMatchObject({ code: '42501' });
    }
  });
});

describe('startingPointOf', () => {
  it.each<[string, StartingPoint]>([
    ['an empty project', { kind: 'empty' }],
    ['a seeded project', { kind: 'seed', seed: 'node-starter' }],
  ])('reads the starting point of %s', async (_case, startingPoint) => {
    const { orgId, projectId } = await aProject(startingPoint);
    expect(await startingPointOf(orgId, projectId)).toEqual({ ok: true, value: startingPoint });
  });

  it('finds no project of another organization', async () => {
    const theirs = await aProject();
    const mine = await anOrganization(postgres.owner, ids);
    expect(await startingPointOf(mine, theirs.projectId)).toMatchObject({
      ok: false,
      error: { code: 'ProjectNotFound' },
    });
  });
});
