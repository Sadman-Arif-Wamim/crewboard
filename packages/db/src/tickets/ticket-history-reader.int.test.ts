import { addBlocker, type TicketHistoryReader } from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import { createTicket, eventCatalogue } from '@crewboard/domain';
import { ProjectId, TicketId, type OrgId, type UserId } from '@crewboard/kernel';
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
import { blockerStoreIn } from './blocker-store.ts';
import {
  createTicketHistoryReader,
  historyFirstPageSql,
  historyNextPageSql,
} from './ticket-history-reader.ts';
import { ticketStoreIn } from './ticket-store.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(49));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const signal = () => AbortSignal.timeout(60_000);
const indexName = 'events_org_id_ticket_id_seq_idx';

let postgres: TestPostgres;
let reader: TicketHistoryReader;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
  reader = createTicketHistoryReader({
    pool: postgres.app,
    eventStore,
    catalogue: eventCatalogue,
  });
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

/** Creates a ticket through the store, with its real `ticket.created` event. */
async function aTicket(orgId: OrgId, projectId: ProjectId, createdBy: UserId): Promise<TicketId> {
  const decision = createTicket(
    { clock, ids },
    { projectId, createdBy, title: 'Add a health endpoint', description: '', lane: 'backend' },
  );
  if (!decision.ok) {
    throw new Error('Expected a valid ticket.');
  }
  await withOrgTransaction(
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
  return decision.value.ticket.id;
}

/** Makes `ticketId` wait for `blockerId` through the store, with its real event. */
async function aBlocker(
  where: { orgId: OrgId; projectId: ProjectId; userId: UserId },
  ticketId: TicketId,
  blockerId: TicketId,
): Promise<void> {
  const added = await withOrgTransaction(
    postgres.app,
    where.orgId,
    (transaction) =>
      addBlocker(
        { clock, store: blockerStoreIn(transaction, eventStore), tracer: createRecordingTracer() },
        { projectId: where.projectId, ticketId, blockerId, changedBy: where.userId, traceId },
      ),
    { signal: signal() },
  );
  if (!added.ok) {
    throw new Error(`Expected the blocker to be added: ${added.error.code}`);
  }
}

/** A project with ticket `waiting`, which waits for `blocker`; every write made its event. */
async function aProjectWithHistory() {
  const seeded = await aPopulatedOrganization(postgres.owner, ids);
  const waiting = await aTicket(seeded.orgId, seeded.projectId, seeded.userId);
  const blocker = await aTicket(seeded.orgId, seeded.projectId, seeded.userId);
  await aBlocker(seeded, waiting, blocker);
  return { ...seeded, waiting, blocker };
}

function read(
  orgId: OrgId,
  projectId: ProjectId,
  ticketId: TicketId,
  page: { beforeSeq?: number; limit?: number } = {},
) {
  return reader.read(
    orgId,
    projectId,
    ticketId,
    { beforeSeq: page.beforeSeq, limit: page.limit ?? 10 },
    signal(),
  );
}

describe('createTicketHistoryReader', () => {
  it('reads the events the stores really wrote about the ticket, newest first', async () => {
    const { orgId, projectId, userId, waiting, blocker } = await aProjectWithHistory();
    const history = await read(orgId, projectId, waiting);
    if (!history.ok) {
      throw new Error(`Expected a history: ${history.error.code}`);
    }
    // Proves the query's key is the one the stored payloads hold: a mismatch reads nothing.
    expect(history.value.events.map((event) => [event.seq, event.type])).toEqual([
      [3, 'ticket.blocker_added'],
      [1, 'ticket.created'],
    ]);
    expect(history.value.events.map((event) => event.payload)).toEqual([
      expect.objectContaining({ ticket_id: waiting, blocker_id: blocker }),
      expect.objectContaining({ ticket_id: waiting, created_by: userId }),
    ]);
    expect(history.value.events[0]?.actor).toEqual({ kind: 'user', userId });
    expect(history.value.eventSeq).toBe(3);
  });

  it('marks an event of a newer release, and shows the ones around it', async () => {
    const { orgId, projectId, waiting } = await aProjectWithHistory();
    const older = createTicketHistoryReader({
      pool: postgres.app,
      eventStore,
      // The release before blockers were recorded, reading what a later one wrote.
      catalogue: { 'ticket.created': eventCatalogue['ticket.created'] },
    });
    const history = await older.read(
      orgId,
      projectId,
      waiting,
      { beforeSeq: undefined, limit: 10 },
      signal(),
    );
    expect(history.ok && history.value.events).toMatchObject([
      { seq: 3, type: 'ticket.blocker_added', isUnknown: true, payload: {} },
      { seq: 1, type: 'ticket.created', payload: { ticket_id: waiting } },
    ]);
  });

  it('leaves out events that name the ticket only as a blocker', async () => {
    const { orgId, projectId, blocker } = await aProjectWithHistory();
    const history = await read(orgId, projectId, blocker);
    expect(history.ok && history.value.events.map((event) => event.type)).toEqual([
      'ticket.created',
    ]);
  });

  it('pages back from before a seq', async () => {
    const { orgId, projectId, waiting } = await aProjectWithHistory();
    const older = await read(orgId, projectId, waiting, { beforeSeq: 3 });
    expect(older.ok && older.value.events.map((event) => event.seq)).toEqual([1]);
    const newest = await read(orgId, projectId, waiting, { limit: 1 });
    expect(newest.ok && newest.value.events.map((event) => event.seq)).toEqual([3]);
  });

  it('refuses a ticket of another project, an unknown project and another organization’s ticket', async () => {
    const { orgId, projectId, waiting } = await aProjectWithHistory();
    const otherProject = ProjectId.generate(ids);
    await postgres.owner.query(
      "INSERT INTO projects (id, org_id, key, name) VALUES ($1, $2, 'OTHER', 'Other project')",
      [otherProject, orgId],
    );
    expect(await read(orgId, otherProject, waiting)).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'TicketNotFound' }) as unknown,
    });
    expect(await read(orgId, ProjectId.generate(ids), waiting)).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'ProjectNotFound' }) as unknown,
    });
    // Row-level security: another organization cannot see the project, let alone its events.
    const other = await aPopulatedOrganization(postgres.owner, ids);
    expect(await read(other.orgId, projectId, waiting)).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'ProjectNotFound' }) as unknown,
    });
  });

  // Seeding appends 3,000 events one by one through the event store (architecture rule 3), each
  // chained to the one before, which can outlast the default 5 s on a slow runner. Like the
  // feed's plan test, it gets a minute.
  it('reads a page through events_org_id_ticket_id_seq_idx, finding the stored events', async () => {
    const { orgId, projectId, userId, waiting } = await aProjectWithHistory();
    // Real-shaped events about 3,000 other tickets, so the planner has a reason to choose.
    await withOrgTransaction(
      postgres.app,
      orgId,
      async (transaction) => {
        for (let n = 0; n < 3_000; n += 1) {
          const appended = await eventStore.append(transaction, {
            type: 'ticket.created',
            version: 1,
            actor: { kind: 'user', userId },
            traceId,
            payload: {
              org_id: orgId,
              project_id: projectId,
              ticket_id: TicketId.generate(ids),
              created_by: userId,
            },
          });
          if (!appended.ok) {
            throw new Error(appended.error.message);
          }
        }
      },
      { signal: signal(), statementTimeoutMs: 10_000 },
    );
    await postgres.owner.query('ANALYZE events');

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
    const first = await explain(historyFirstPageSql, [orgId, waiting, 51]);
    const next = await explain(historyNextPageSql, [orgId, waiting, 3, 51]);
    process.stdout.write(
      `\n--- EXPLAIN (ANALYZE, BUFFERS) of the first page of a ticket's history, as crewboard_app, limit 51 ---\n${first}\n` +
        `--- EXPLAIN (ANALYZE, BUFFERS) of a later page of a ticket's history, as crewboard_app, limit 51 ---\n${next}\n---\n`,
    );
    for (const plan of [first, next]) {
      expect(plan).not.toContain('Seq Scan on events');
      // The index node itself must find the stored events: an index on another key than the
      // one the catalogue stores would never be chosen for this query, or would find nothing.
      const indexLine = plan.split('\n').find((line) => line.includes(indexName));
      expect(indexLine, `the plan reads ${indexName}`).toBeDefined();
      expect(indexLine).toMatch(/\(actual time=[^)]*rows=[1-9]\d*/);
    }
  }, 60_000);
});
