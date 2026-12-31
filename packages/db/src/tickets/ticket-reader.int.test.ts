import type { TicketReader } from '@crewboard/app';
import { createTicket, eventCatalogue, type DraftTicket } from '@crewboard/domain';
import { ProjectId, RunId, TicketId, type OrgId, type UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { stringField } from '../rows.ts';
import { aPopulatedOrganization } from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { queryRunnerOf, withOrgTransaction } from '../transaction.ts';
import { ticketLabelsSql } from './label-rows.ts';
import { createTicketReader, firstPageSql, nextPageSql, oneTicketSql } from './ticket-reader.ts';
import { ticketStoreIn } from './ticket-store.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(45));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const signal = () => AbortSignal.timeout(10_000);

let postgres: TestPostgres;
let reader: TicketReader;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
  reader = createTicketReader({ pool: postgres.app, eventStore });
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

/**
 * An organization with a project, whose two seeded tickets, the first waiting for the second,
 * the owner wrote without events.
 */
async function anOrganizationWithAProject() {
  const seeded = await aPopulatedOrganization(postgres.owner, ids);
  const edge = await postgres.owner.query(
    'SELECT ticket_id, blocker_id FROM ticket_blockers WHERE project_id = $1',
    [seeded.projectId],
  );
  const waiting = TicketId.parse(stringField(edge.rows[0], 'ticket_id'));
  const blocker = TicketId.parse(stringField(edge.rows[0], 'blocker_id'));
  if (!waiting.ok || !blocker.ok) {
    throw new Error('Expected the seeded tickets.');
  }
  return { ...seeded, waitingId: waiting.value, blockerId: blocker.value };
}

/** Creates tickets through the store, each with its event, as the create route does. */
async function someTickets(
  orgId: OrgId,
  projectId: ProjectId,
  createdBy: UserId,
  count: number,
): Promise<readonly DraftTicket[]> {
  const created: DraftTicket[] = [];
  for (let index = 0; index < count; index += 1) {
    const decision = createTicket(
      { clock, ids },
      {
        projectId,
        createdBy,
        title: `Ticket ${String(index)}`,
        description: '',
        lane: 'docs',
        acceptanceCriteria: ['Say it once.', 'Say “hello, world”.'],
      },
    );
    if (!decision.ok) {
      throw new Error('Expected a valid ticket.');
    }
    const recorded = await withOrgTransaction(
      postgres.app,
      orgId,
      (transaction) =>
        ticketStoreIn(transaction, eventStore).create(
          decision.value,
          { blockers: [], labels: [] },
          traceId,
        ),
      { signal: signal() },
    );
    if (!recorded.ok) {
      throw new Error(recorded.error.message);
    }
    created.push({ ...decision.value.ticket, key: recorded.value.key });
  }
  return created;
}

describe('createTicketReader', () => {
  it('lists a project’s tickets in id order, with the event seq of the same snapshot', async () => {
    const { orgId, userId, projectId, waitingId, blockerId } = await anOrganizationWithAProject();
    const created = await someTickets(orgId, projectId, userId, 3);
    const all = await reader.list(orgId, projectId, { afterId: undefined, limit: 10 }, signal());
    if (!all.ok) {
      throw new Error('Expected a page.');
    }
    expect(all.value.eventSeq).toBe(3);
    expect(all.value.tickets.map((ticket) => ticket.id)).toEqual(
      [waitingId, blockerId, ...created.map((ticket) => ticket.id)].sort(),
    );
    expect(all.value.tickets).toEqual(expect.arrayContaining([...created]));
    expect(created.map((ticket) => ticket.key)).toEqual(['EXAMPLE-3', 'EXAMPLE-4', 'EXAMPLE-5']);
    expect(all.value.blockers).toEqual(new Map([[waitingId, [blockerId]]]));
    expect(all.value.labels).toEqual(new Map([[waitingId, ['Bug']]]));
  });

  it('reads blockers only for the tickets on the page, each list in id order', async () => {
    const { orgId, userId, projectId, waitingId, blockerId } = await anOrganizationWithAProject();
    const [newer] = await someTickets(orgId, projectId, userId, 1);
    await postgres.owner.query(
      `INSERT INTO ticket_blockers (org_id, project_id, ticket_id, blocker_id, created_at)
       VALUES ($1, $2, $3, $4, now())`,
      [orgId, projectId, waitingId, newer?.id],
    );
    const all = await reader.list(orgId, projectId, { afterId: undefined, limit: 10 }, signal());
    expect(all.ok && all.value.blockers.get(waitingId)).toEqual([blockerId, newer?.id].toSorted());
    const page = await reader.list(orgId, projectId, { afterId: waitingId, limit: 10 }, signal());
    expect(page.ok && page.value.blockers.has(waitingId)).toBe(false);
  });

  it('starts a page after the ticket it is given, and stops at its limit', async () => {
    const { orgId, userId, projectId } = await anOrganizationWithAProject();
    await someTickets(orgId, projectId, userId, 4);
    const all = await reader.list(orgId, projectId, { afterId: undefined, limit: 10 }, signal());
    const ordered = all.ok ? all.value.tickets.map((ticket) => ticket.id) : [];
    const page = await reader.list(orgId, projectId, { afterId: ordered[1], limit: 2 }, signal());
    expect(page.ok && page.value.tickets.map((ticket) => ticket.id)).toEqual(ordered.slice(2, 4));
  });

  it('gets one ticket with the event seq of its snapshot', async () => {
    const { orgId, userId, projectId } = await anOrganizationWithAProject();
    const [ticket] = await someTickets(orgId, projectId, userId, 2);
    const found = await reader.get(
      orgId,
      projectId,
      ticket?.id ?? TicketId.generate(ids),
      signal(),
    );
    expect(found).toEqual({
      ok: true,
      value: { ticket, blockerIds: [], labels: [], waiting: new Map(), eventSeq: 2 },
    });
  });

  it('gets one ticket with what it waits for and its labels', async () => {
    const { orgId, projectId, waitingId, blockerId } = await anOrganizationWithAProject();
    expect(await reader.get(orgId, projectId, waitingId, signal())).toMatchObject({
      ok: true,
      value: { ticket: { id: waitingId }, blockerIds: [blockerId], labels: ['Bug'] },
    });
  });

  it('refuses a project the organization does not have, on both reads', async () => {
    const { orgId, waitingId } = await anOrganizationWithAProject();
    const unknown = ProjectId.generate(ids);
    const page = { afterId: undefined, limit: 10 };
    expect(await reader.list(orgId, unknown, page, signal())).toMatchObject({
      ok: false,
      error: { code: 'ProjectNotFound' },
    });
    // The seeded ticket is a real one, in another of the organization's projects.
    expect(await reader.get(orgId, unknown, waitingId, signal())).toMatchObject({
      ok: false,
      error: { code: 'ProjectNotFound' },
    });
  });

  it('refuses another organization’s project and tickets as if they did not exist', async () => {
    const own = await anOrganizationWithAProject();
    const other = await anOrganizationWithAProject();
    const [othersTicket] = await someTickets(other.orgId, other.projectId, other.userId, 1);
    const page = { afterId: undefined, limit: 10 };
    expect(await reader.list(own.orgId, other.projectId, page, signal())).toMatchObject({
      ok: false,
      error: { code: 'ProjectNotFound' },
    });
    const ticketId = othersTicket?.id ?? TicketId.generate(ids);
    expect(await reader.get(own.orgId, other.projectId, ticketId, signal())).toMatchObject({
      ok: false,
      error: { code: 'ProjectNotFound' },
    });
    expect(await reader.get(own.orgId, own.projectId, ticketId, signal())).toMatchObject({
      ok: false,
      error: { code: 'TicketNotFound' },
    });
  });

  it('refuses a ticket of another of the organization’s projects with TicketNotFound', async () => {
    const { orgId, userId, projectId } = await anOrganizationWithAProject();
    const otherProject = ProjectId.generate(ids);
    await postgres.owner.query(
      "INSERT INTO projects (id, org_id, key, name) VALUES ($1, $2, 'OTHER', 'Other Project')",
      [otherProject, orgId],
    );
    const [ticket] = await someTickets(orgId, otherProject, userId, 1);
    expect(
      await reader.get(orgId, projectId, ticket?.id ?? TicketId.generate(ids), signal()),
    ).toMatchObject({ ok: false, error: { code: 'TicketNotFound' } });
  });

  it('reads a ticket in every state, with only the data that state carries', async () => {
    const { orgId, userId, projectId } = await anOrganizationWithAProject();
    const [runId, since] = [RunId.generate(ids), new Date(clock.nowEpochMs())];
    const at = since.getTime();
    const none = { runId: null, approvedBy: null, reason: null };
    // The seed made the project's first two tickets.
    let number = 2;
    for (const [stored, state] of [
      [{ ...none, status: 'Ready' }, { readyAtEpochMs: at }],
      [
        { ...none, status: 'InProgress', runId },
        { runId, startedAtEpochMs: at },
      ],
      [
        { ...none, status: 'InQa', runId },
        { runId, qaStartedAtEpochMs: at },
      ],
      [{ ...none, status: 'InReview' }, { reviewRequestedAtEpochMs: at }],
      [
        { ...none, status: 'Done', approvedBy: userId },
        { approvedBy: userId, doneAtEpochMs: at },
      ],
      [
        { ...none, status: 'Blocked', reason: 'Why.' },
        { reason: 'Why.', blockedAtEpochMs: at },
      ],
    ] as const) {
      const id = TicketId.generate(ids);
      number += 1;
      await postgres.owner.query(
        `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at,
           status, status_since, run_id, approved_by, block_reason)
         VALUES ($1, $2, $3, 'Example ticket', 'Some work.', 'docs', $5, $4, $5, $6, $7, $8)`,
        [
          ...[id, orgId, projectId, stored.status, since],
          ...[stored.runId, stored.approvedBy, stored.reason],
        ],
      );
      const found = await reader.get(orgId, projectId, id, signal());
      expect(found.ok && found.value.ticket, stored.status).toEqual({
        id,
        key: `EXAMPLE-${String(number)}`,
        projectId,
        title: 'Example ticket',
        description: 'Some work.',
        lane: 'docs',
        acceptanceCriteria: [],
        revision: 1,
        createdAtEpochMs: at,
        status: stored.status,
        ...state,
      });
    }
  });

  it('rejects when its caller’s signal has aborted', async () => {
    const { orgId, projectId } = await anOrganizationWithAProject();
    await expect(
      reader.list(
        orgId,
        projectId,
        { afterId: undefined, limit: 10 },
        AbortSignal.abort(new Error('the request ended')),
      ),
    ).rejects.toThrow('the request ended');
  });

  it('prints the plans of its queries, for the pull request, and uses the indexes', async () => {
    // Two organizations of ten projects each, with enough tickets in a project that the planner
    // reads a page in the index's order. It reads all of a small project and sorts it instead.
    const orgs = [await anOrganizationWithAProject(), await anOrganizationWithAProject()];
    for (const { orgId } of orgs) {
      const projectIds = Array.from({ length: 10 }, () => ProjectId.generate(ids));
      await postgres.owner.query(
        `INSERT INTO projects (id, org_id, key, name)
         SELECT id, $1, 'P' || ordinality, 'Example Project'
         FROM unnest($2::uuid[]) WITH ORDINALITY AS seeded (id, ordinality)`,
        [orgId, projectIds],
      );
      const ticketIds = Array.from({ length: 5_000 }, () => TicketId.generate(ids));
      await postgres.owner.query(
        `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at)
         SELECT id, $1, ($2::uuid[])[1 + ordinality % 10], 'Example ticket', '', 'backend', now()
         FROM unnest($3::uuid[]) WITH ORDINALITY AS seeded (id, ordinality)`,
        [orgId, projectIds, ticketIds],
      );
    }
    // Five labels on every ticket, so that a page's labels are a small part of a big table.
    const labelKeys = ['api', 'bug', 'docs', 'ui', 'urgent'];
    await postgres.owner.query(
      `INSERT INTO project_labels (org_id, project_id, key, name)
       SELECT org_id, id, label, label FROM projects, unnest($1::text[]) AS label
       ON CONFLICT DO NOTHING`,
      [labelKeys],
    );
    await postgres.owner.query(
      `INSERT INTO ticket_labels (org_id, project_id, ticket_id, label_key)
       SELECT org_id, project_id, id, label FROM tickets, unnest($1::text[]) AS label
       ON CONFLICT DO NOTHING`,
      [labelKeys],
    );
    await postgres.owner.query('ANALYZE projects, tickets, project_labels, ticket_labels');
    const orgId = orgs[0]?.orgId;
    if (orgId === undefined) {
      throw new Error('Expected an organization.');
    }
    const busiest = await postgres.owner.query(
      `SELECT project_id FROM tickets WHERE org_id = $1
       GROUP BY project_id ORDER BY count(*) DESC LIMIT 1`,
      [orgId],
    );
    const listedProject = stringField(busiest.rows[0], 'project_id');
    const middle = await postgres.owner.query(
      'SELECT id FROM tickets WHERE org_id = $1 AND project_id = $2 ORDER BY id OFFSET 50 LIMIT 1',
      [orgId, listedProject],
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
          return plan.rows.map((row) => stringField(row, 'QUERY PLAN')).join('\n');
        },
        { signal: signal(), access: 'snapshot' },
      );
    const first = await explain(firstPageSql, [orgId, listedProject, 51]);
    const next = await explain(nextPageSql, [orgId, listedProject, afterId, 51]);
    const one = await explain(oneTicketSql, [orgId, listedProject, afterId]);
    const pageOfTickets = await postgres.owner.query(
      'SELECT id FROM tickets WHERE org_id = $1 AND project_id = $2 ORDER BY id LIMIT 51',
      [orgId, listedProject],
    );
    const labels = await explain(ticketLabelsSql, [
      orgId,
      pageOfTickets.rows.map((row) => stringField(row, 'id')),
    ]);
    process.stdout.write(
      `\n--- EXPLAIN (ANALYZE, BUFFERS) of the first page of a project's tickets, as crewboard_app, limit 51 ---\n${first}\n` +
        `--- EXPLAIN (ANALYZE, BUFFERS) of a later page of a project's tickets, as crewboard_app, limit 51 ---\n${next}\n` +
        `--- EXPLAIN (ANALYZE, BUFFERS) of one ticket with its project, as crewboard_app ---\n${one}\n` +
        `--- EXPLAIN (ANALYZE, BUFFERS) of the labels of a page's tickets, as crewboard_app ---\n${labels}\n---\n`,
    );
    // 51 of 10,000 tickets: their labels are 255 of 50,000 rows, one range of the primary key for each.
    expect(labels).not.toContain('Seq Scan on ticket_labels');
    // Only the tickets side is asserted. Projects stay few in a test database, so a sequential
    // scan of them is the planner's right choice there, and the plan says nothing about tickets.
    for (const plan of [first, next, one]) {
      expect(plan).not.toContain('Seq Scan on tickets');
    }
    for (const plan of [first, next]) {
      // 0012's index or the identical unique index 0013 added: the planner may pick either.
      expect(plan).toMatch(/tickets_org_id_project_id_id_(idx|key)/);
    }
    // get-one finds the ticket through either index that leads with org_id and covers its ID.
    expect(one).toMatch(/tickets_org_id_id_key|tickets_org_id_project_id_id_(idx|key)/);
  });
});
