import { createTicket, eventCatalogue } from '@crewboard/domain';
import { ProjectId, type OrgId, type UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { aPopulatedOrganization } from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { queryRunnerOf, withOrgTransaction, type OrgTransaction } from '../transaction.ts';
import { ticketStoreIn } from './ticket-store.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(44));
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

function aDecision(projectId: ProjectId, createdBy: UserId) {
  const decision = createTicket(
    { clock, ids },
    {
      projectId,
      createdBy,
      title: 'Add a health endpoint',
      description: 'Answer GET /healthz with 200.\nNothing else.',
      lane: 'backend',
    },
  );
  if (!decision.ok) {
    throw new Error('Expected a valid ticket.');
  }
  return decision.value;
}

function inOrg<T>(orgId: OrgId, work: (transaction: OrgTransaction) => Promise<T>): Promise<T> {
  return withOrgTransaction(postgres.app, orgId, work, options());
}

/** Runs one statement as crewboard_app, acting for the organization. */
function asApp(orgId: OrgId, sql: string, values: readonly unknown[]) {
  return inOrg(orgId, (transaction) => queryRunnerOf(transaction).query(sql, values));
}

/** What crewboard_app sees of the organization's tickets and events. */
function seenBy(orgId: OrgId) {
  return inOrg(orgId, async (transaction) => {
    const runner = queryRunnerOf(transaction);
    const tickets = await runner.query(
      `SELECT id, org_id, project_id, title, description, lane, status, created_at
       FROM tickets ORDER BY created_at, id`,
      [],
    );
    const events = await runner.query(
      'SELECT seq, type, actor, payload FROM events ORDER BY seq',
      [],
    );
    return { tickets: tickets.rows, events: events.rows };
  });
}

describe('ticketStoreIn', () => {
  it('stores a draft with its fields and its ticket.created event, returning its seq', async () => {
    const { orgId, userId, projectId } = await aPopulatedOrganization(postgres.owner, ids);
    const decision = aDecision(projectId, userId);
    const created = await inOrg(orgId, (transaction) =>
      ticketStoreIn(transaction, eventStore).create(decision, traceId),
    );
    expect(created).toEqual({ ok: true, value: { eventSeq: 1 } });

    const seen = await seenBy(orgId);
    expect(seen.tickets).toContainEqual({
      id: decision.ticket.id,
      org_id: orgId,
      project_id: projectId,
      title: 'Add a health endpoint',
      description: 'Answer GET /healthz with 200.\nNothing else.',
      lane: 'backend',
      status: 'Draft',
      created_at: new Date(decision.ticket.createdAtEpochMs),
    });
    expect(seen.events).toEqual([
      {
        seq: '1',
        type: 'ticket.created',
        actor: { kind: 'user', user_id: userId },
        payload: {
          org_id: orgId,
          project_id: projectId,
          ticket_id: decision.ticket.id,
          created_by: userId,
        },
      },
    ]);
  });

  it('refuses a project the organization does not have, writes nothing, and stays usable', async () => {
    const { orgId, userId } = await aPopulatedOrganization(postgres.owner, ids);
    const before = await seenBy(orgId);
    const outcome = await inOrg(orgId, async (transaction) => {
      const created = await ticketStoreIn(transaction, eventStore).create(
        aDecision(ProjectId.generate(ids), userId),
        traceId,
      );
      const usable = await queryRunnerOf(transaction).query('SELECT 1 AS one', []);
      return { created, usable: usable.rows };
    });
    expect(outcome).toEqual({
      created: {
        ok: false,
        error: expect.objectContaining({ code: 'ProjectNotFound' }) as unknown,
      },
      usable: [{ one: 1 }],
    });
    expect(await seenBy(orgId)).toEqual(before);
  });

  it('refuses another organization’s project with ProjectNotFound and writes nothing there', async () => {
    const orgA = await aPopulatedOrganization(postgres.owner, ids);
    const orgB = await aPopulatedOrganization(postgres.owner, ids);
    const beforeB = await seenBy(orgB.orgId);
    const created = await inOrg(orgA.orgId, (transaction) =>
      ticketStoreIn(transaction, eventStore).create(
        aDecision(orgB.projectId, orgA.userId),
        traceId,
      ),
    );
    expect(created).toMatchObject({ ok: false, error: { code: 'ProjectNotFound' } });
    expect(await seenBy(orgB.orgId)).toEqual(beforeB);
    expect((await seenBy(orgA.orgId)).events).toEqual([]);
  });

  it('shows an organization none of another organization’s tickets', async () => {
    const orgA = await aPopulatedOrganization(postgres.owner, ids);
    const orgB = await aPopulatedOrganization(postgres.owner, ids);
    const decision = aDecision(orgA.projectId, orgA.userId);
    await inOrg(orgA.orgId, (transaction) =>
      ticketStoreIn(transaction, eventStore).create(decision, traceId),
    );
    const seenByB = await asApp(orgB.orgId, 'SELECT id FROM tickets WHERE id = $1', [
      decision.ticket.id,
    ]);
    expect(seenByB.rows).toEqual([]);
  });

  it('refuses a ticket row written for another organization', async () => {
    const orgA = await aPopulatedOrganization(postgres.owner, ids);
    const orgB = await aPopulatedOrganization(postgres.owner, ids);
    const insert = asApp(
      orgA.orgId,
      `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at)
       VALUES ($1, $2, $3, 'Sneaky', '', 'backend', now())`,
      [ids.next(), orgB.orgId, orgB.projectId],
    );
    await expect(insert).rejects.toMatchObject({ code: '42501' });
  });
});

describe('the application role on tickets', () => {
  it('may select every column and insert every column but status, and nothing else', async () => {
    const granted = await postgres.owner.query<{ privilege: string; column: string }>(`
      SELECT privilege_type AS privilege, column_name AS column
      FROM information_schema.column_privileges
      WHERE grantee = 'crewboard_app' AND table_schema = 'public' AND table_name = 'tickets'
      ORDER BY privilege_type, column_name`);
    const columns = ['created_at', 'description', 'id', 'lane', 'org_id', 'project_id', 'title'];
    expect(granted.rows).toEqual([
      ...columns.map((column) => ({ privilege: 'INSERT', column })),
      ...[...columns, 'status'].sort().map((column) => ({ privilege: 'SELECT', column })),
    ]);

    const tableWide = await postgres.owner.query<{ privilege: string }>(`
      SELECT privilege_type AS privilege
      FROM information_schema.table_privileges
      WHERE grantee = 'crewboard_app' AND table_schema = 'public' AND table_name = 'tickets'`);
    expect(tableWide.rows).toEqual([{ privilege: 'SELECT' }]);
  });

  it('cannot write a status directly: not on insert, update or delete', async () => {
    const { orgId, projectId } = await aPopulatedOrganization(postgres.owner, ids);
    const ticketId = ids.next();
    const statements: readonly [string, readonly unknown[]][] = [
      [
        `INSERT INTO tickets (id, org_id, project_id, title, description, lane, status, created_at)
         VALUES ($1, $2, $3, 'Already done', '', 'backend', 'Done', now())`,
        [ticketId, orgId, projectId],
      ],
      ["UPDATE tickets SET status = 'Done'", []],
      ["UPDATE tickets SET title = 'Renamed'", []],
      ['DELETE FROM tickets', []],
    ];
    for (const [sql, values] of statements) {
      await expect(asApp(orgId, sql, values), sql).rejects.toMatchObject({ code: '42501' });
    }
    // The ticket the test tried to write as already done was never stored.
    const written = await asApp(orgId, 'SELECT status FROM tickets WHERE id = $1', [ticketId]);
    expect(written.rows).toEqual([]);
  });
});
