import {
  decideCreateProject,
  emptyStartingPoint,
  eventCatalogue,
  parseProjectKey,
  parseProjectName,
  type StartingPoint,
} from '@crewboard/domain';
import type { OrgId, UserId } from '@crewboard/kernel';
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

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(42));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const options = () => ({ signal: AbortSignal.timeout(10_000) });

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

function aDecision(
  orgId: OrgId,
  createdBy: UserId,
  key: string,
  startingPoint: StartingPoint = emptyStartingPoint,
) {
  const parsedKey = parseProjectKey(key);
  const name = parseProjectName('Example Project');
  if (!parsedKey.ok || !name.ok) {
    throw new Error('Expected a valid key and name.');
  }
  return decideCreateProject(
    { clock, ids },
    { orgId, key: parsedKey.value, name: name.value, startingPoint, createdBy },
  );
}

/** Creates a project in its own transaction, as a write route would. */
function create(orgId: OrgId, createdBy: UserId, key: string, startingPoint?: StartingPoint) {
  return withOrgTransaction(
    postgres.app,
    orgId,
    (transaction) =>
      projectStoreIn(transaction, eventStore).create(
        aDecision(orgId, createdBy, key, startingPoint),
        traceId,
      ),
    options(),
  );
}

/** What crewboard_app sees of the organization's projects and events. */
function seenBy(orgId: OrgId) {
  return withOrgTransaction(
    postgres.app,
    orgId,
    async (transaction) => {
      const runner = queryRunnerOf(transaction);
      const projects = await runner.query(
        'SELECT org_id, key, seed FROM projects ORDER BY key',
        [],
      );
      const events = await runner.query('SELECT seq, type, payload FROM events ORDER BY seq', []);
      return { projects: projects.rows, events: events.rows };
    },
    options(),
  );
}

describe('projectStoreIn', () => {
  it('stores the project and its project.created event, returning its seq', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const userId = await aUser(postgres.owner, ids);
    const created = await create(orgId, userId, 'CREW');
    expect(created).toEqual({ ok: true, value: { eventSeq: 1 } });

    const seen = await seenBy(orgId);
    expect(seen.projects).toEqual([{ org_id: orgId, key: 'CREW', seed: null }]);
    expect(seen.events).toEqual([
      {
        seq: '1',
        type: 'project.created',
        payload: { org_id: orgId, project_id: expect.any(String) as unknown, created_by: userId },
      },
    ]);
  });

  it('records the seed a project starts from, and keeps it out of the event', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const userId = await aUser(postgres.owner, ids);
    await create(orgId, userId, 'SEEDED', { kind: 'seed', seed: 'node-starter' });

    const seen = await seenBy(orgId);
    expect(seen.projects).toEqual([{ org_id: orgId, key: 'SEEDED', seed: 'node-starter' }]);
    expect(seen.events).toEqual([
      expect.objectContaining({
        payload: { org_id: orgId, project_id: expect.any(String) as unknown, created_by: userId },
      }),
    ]);
  });

  it.each([['Node-Starter'], ['../node-starter'], ['']])(
    'leaves the database refusing a seed column of %j',
    async (seed) => {
      const orgId = await anOrganization(postgres.owner, ids);
      await expect(
        postgres.owner.query(
          'INSERT INTO projects (id, org_id, key, name, seed) VALUES ($1, $2, $3, $4, $5)',
          [ids.next(), orgId, 'BAD', 'Example Project', seed],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    },
  );

  it('refuses a taken key, writes nothing, and leaves the transaction usable', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const userId = await aUser(postgres.owner, ids);
    await create(orgId, userId, 'CREW');

    const afterRefusal = await withOrgTransaction(
      postgres.app,
      orgId,
      async (transaction) => {
        const refused = await projectStoreIn(transaction, eventStore).create(
          aDecision(orgId, userId, 'CREW'),
          traceId,
        );
        const stillUsable = await queryRunnerOf(transaction).query('SELECT 1 AS one', []);
        return { refused, stillUsable: stillUsable.rows };
      },
      options(),
    );
    expect(afterRefusal).toEqual({
      refused: {
        ok: false,
        error: expect.objectContaining({ code: 'ProjectKeyTaken' }) as unknown,
      },
      stillUsable: [{ one: 1 }],
    });
    const seen = await seenBy(orgId);
    expect(seen.projects).toHaveLength(1);
    expect(seen.events).toHaveLength(1);
  });

  it('gives exactly one of two concurrent creates of a key the project', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const userId = await aUser(postgres.owner, ids);
    const outcomes = await Promise.all([
      create(orgId, userId, 'RACE'),
      create(orgId, userId, 'RACE'),
    ]);
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(outcomes.filter((outcome) => !outcome.ok)).toHaveLength(1);
    expect((await seenBy(orgId)).events).toHaveLength(1);
  });

  it('keeps keys per organization, and each organization sees only its own projects', async () => {
    const orgA = await anOrganization(postgres.owner, ids);
    const orgB = await anOrganization(postgres.owner, ids);
    const userId = await aUser(postgres.owner, ids);
    expect((await create(orgA, userId, 'SAME')).ok).toBe(true);
    expect((await create(orgB, userId, 'SAME')).ok).toBe(true);
    expect((await seenBy(orgA)).projects).toEqual([{ org_id: orgA, key: 'SAME', seed: null }]);
    expect((await seenBy(orgB)).projects).toEqual([{ org_id: orgB, key: 'SAME', seed: null }]);
  });

  it("refuses to create a project in another organization's transaction", async () => {
    const orgA = await anOrganization(postgres.owner, ids);
    const orgB = await anOrganization(postgres.owner, ids);
    const userId = await aUser(postgres.owner, ids);
    const crossing = withOrgTransaction(
      postgres.app,
      orgA,
      (transaction) =>
        projectStoreIn(transaction, eventStore).create(aDecision(orgB, userId, 'CROSS'), traceId),
      options(),
    );
    await expect(crossing).rejects.toMatchObject({ code: '42501' });
  });
});
