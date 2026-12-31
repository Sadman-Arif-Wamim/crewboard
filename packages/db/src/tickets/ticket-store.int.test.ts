import { createTicket as createTicketAs } from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import { createTicket, eventCatalogue, TicketStatus, ticketStatusChanges } from '@crewboard/domain';
import { ProjectId, TicketId, type OrgId, type UserId } from '@crewboard/kernel';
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
const noLinks = { blockers: [], labels: [] };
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
      acceptanceCriteria: ['GET /healthz answers 200.'],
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
      `SELECT id, org_id, project_id, number, title, description, lane, acceptance_criteria,
         revision, status, created_at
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
      ticketStoreIn(transaction, eventStore).create(decision, noLinks, traceId),
    );
    expect(created).toMatchObject({ ok: true, value: { eventSeq: 1 } });

    const seen = await seenBy(orgId);
    expect(seen.tickets).toContainEqual({
      id: decision.ticket.id,
      org_id: orgId,
      project_id: projectId,
      // The seed made the project's first two tickets.
      number: 3,
      title: 'Add a health endpoint',
      description: 'Answer GET /healthz with 200.\nNothing else.',
      lane: 'backend',
      acceptance_criteria: ['GET /healthz answers 200.'],
      revision: 1,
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

  it('stores labels and blockers with the ticket, answering the seq of the last event', async () => {
    const { orgId, userId, projectId } = await aPopulatedOrganization(postgres.owner, ids);
    const create = (input: { blockerIds: readonly TicketId[]; labels: readonly string[] }) =>
      inOrg(orgId, (transaction) =>
        createTicketAs(
          {
            ...{ clock, ids, tracer: createRecordingTracer() },
            store: ticketStoreIn(transaction, eventStore),
          },
          {
            ...{ projectId, createdBy: userId, title: 'Example ticket', description: '' },
            ...{ lane: 'backend', traceId, ...input },
          },
        ),
      );
    const first = await create({ blockerIds: [], labels: [] });
    const blockerId = first.ok ? first.value.ticket.id : TicketId.generate(ids);
    // The seed made the label Bug, whose spelling stays.
    const second = await create({ blockerIds: [blockerId], labels: ['bug', 'API'] });
    expect(second).toMatchObject({
      ok: true,
      value: { blockerIds: [blockerId], labels: ['API', 'Bug'], eventSeq: 3 },
    });
    expect((await seenBy(orgId)).events).toMatchObject([
      { type: 'ticket.created' },
      { type: 'ticket.created' },
      { type: 'ticket.blocker_added', payload: { blocker_id: blockerId } },
    ]);
    const labels = await asApp(orgId, 'SELECT name FROM project_labels ORDER BY key', []);
    expect(labels.rows).toEqual([{ name: 'API' }, { name: 'Bug' }]);
  });

  it('refuses a project the organization does not have, writes nothing, and stays usable', async () => {
    const { orgId, userId } = await aPopulatedOrganization(postgres.owner, ids);
    const before = await seenBy(orgId);
    const outcome = await inOrg(orgId, async (transaction) => {
      const created = await ticketStoreIn(transaction, eventStore).create(
        aDecision(ProjectId.generate(ids), userId),
        noLinks,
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
        noLinks,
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
      ticketStoreIn(transaction, eventStore).create(decision, noLinks, traceId),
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
  it('may insert every column but a ticket’s number, revision and state, and update a draft’s text', async () => {
    const granted = await postgres.owner.query<{ privilege: string; column: string }>(`
      SELECT privilege_type AS privilege, column_name AS column
      FROM information_schema.column_privileges
      WHERE grantee = 'crewboard_app' AND table_schema = 'public' AND table_name = 'tickets'
      ORDER BY privilege_type, column_name`);
    const text = ['acceptance_criteria', 'description', 'lane', 'title'];
    const columns = [...text, 'created_at', 'id', 'org_id', 'project_id'].sort();
    const state = ['approved_by', 'block_reason', 'run_id', 'status', 'status_since'];
    expect(granted.rows).toEqual([
      ...columns.map((column) => ({ privilege: 'INSERT', column })),
      ...[...columns, 'number', 'revision', ...state]
        .sort()
        .map((column) => ({ privilege: 'SELECT', column })),
      // A trigger holds the text to drafts; draft-store.int.test.ts tries every other status.
      ...[...state, ...text, 'revision'].sort().map((column) => ({ privilege: 'UPDATE', column })),
    ]);

    const tableWide = await postgres.owner.query<{ privilege: string }>(`
      SELECT privilege_type AS privilege
      FROM information_schema.table_privileges
      WHERE grantee = 'crewboard_app' AND table_schema = 'public' AND table_name = 'tickets'`);
    expect(tableWide.rows).toEqual([{ privilege: 'SELECT' }]);
  });

  it('cannot store a ticket that starts past draft, nor number, move or delete one', async () => {
    const { orgId, projectId } = await aPopulatedOrganization(postgres.owner, ids);
    const ticketId = ids.next();
    const statements: readonly [string, readonly unknown[]][] = [
      [
        `INSERT INTO tickets (id, org_id, project_id, title, description, lane, status, created_at)
         VALUES ($1, $2, $3, 'Already done', '', 'backend', 'Done', now())`,
        [ticketId, orgId, projectId],
      ],
      [
        `INSERT INTO tickets (id, org_id, project_id, number, title, description, lane, created_at)
         VALUES ($1, $2, $3, 1000, 'Numbered by hand', '', 'backend', now())`,
        [ticketId, orgId, projectId],
      ],
      ['UPDATE tickets SET number = 1000', []],
      ['UPDATE tickets SET project_id = $1', [ids.next()]],
      ['DELETE FROM tickets', []],
    ];
    for (const [sql, values] of statements) {
      await expect(asApp(orgId, sql, values), sql).rejects.toMatchObject({ code: '42501' });
    }
    // The ticket the test tried to write was never stored.
    const written = await asApp(orgId, 'SELECT status FROM tickets WHERE id = $1', [ticketId]);
    expect(written.rows).toEqual([]);
  });

  // Rule 1 in the database (ADR 0033): every pair of statuses, tried directly in SQL by the role
  // the application connects as, against the domain's own list of changes.
  it('changes a status in SQL only as a domain transition does', async () => {
    const statuses = Object.values(TicketStatus);
    const { orgId, userId, projectId } = await aPopulatedOrganization(postgres.owner, ids);
    /** The columns a status needs beside it, so only the change itself can be refused. */
    const stateOf = (status: TicketStatus): readonly unknown[] => [
      status,
      status === 'Draft' ? null : new Date(clock.nowEpochMs()),
      status === 'InProgress' || status === 'InQa' ? ids.next() : null,
      status === 'Done' ? userId : null,
      status === 'Blocked' ? 'Waiting for credentials' : null,
    ];
    for (const from of statuses) {
      for (const to of statuses.filter((status) => status !== from)) {
        const ticketId = ids.next();
        await postgres.owner.query(
          `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at,
             status, status_since, run_id, approved_by, block_reason)
           VALUES ($1, $2, $3, 'Example ticket', '', 'docs', now(), $4, $5, $6, $7, $8)`,
          [ticketId, orgId, projectId, ...stateOf(from)],
        );
        const change = asApp(
          orgId,
          `UPDATE tickets SET status = $2, status_since = $3, run_id = $4, approved_by = $5,
             block_reason = $6 WHERE id = $1 RETURNING status`,
          [ticketId, ...stateOf(to)],
        );
        if (ticketStatusChanges[from].includes(to)) {
          expect((await change).rows, `${from} to ${to}`).toEqual([{ status: to }]);
        } else {
          await expect(change, `${from} to ${to}`).rejects.toMatchObject({
            code: '23514',
            constraint: 'tickets_status_change',
            message: `A ticket cannot change from ${from} to ${to}.`,
          });
        }
      }
    }
  }, 60_000);

  it('cannot jump a draft straight to done, as even the owner cannot', async () => {
    const { orgId, userId } = await aPopulatedOrganization(postgres.owner, ids);
    const jump = `UPDATE tickets SET status = 'Done', status_since = now(), approved_by = $1
      WHERE org_id = $2`;
    const refused = { code: '23514', constraint: 'tickets_status_change' };
    await expect(asApp(orgId, jump, [userId, orgId])).rejects.toMatchObject(refused);
    await expect(postgres.owner.query(jump, [userId, orgId])).rejects.toMatchObject(refused);
    const stored = await asApp(orgId, 'SELECT DISTINCT status FROM tickets', []);
    expect(stored.rows).toEqual([{ status: 'Draft' }]);
  });
});
