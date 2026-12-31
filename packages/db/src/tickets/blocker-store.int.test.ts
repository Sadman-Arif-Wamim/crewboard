import { addBlocker, removeBlocker, type BlockerStore } from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import { eventCatalogue } from '@crewboard/domain';
import { ProjectId, TicketId, type OrgId, type UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { aPopulatedOrganization, aTicketIn } from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { queryRunnerOf, withOrgTransaction, type OrgTransaction } from '../transaction.ts';
import { blockerStoreIn, projectEdgesSql } from './blocker-store.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(46));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const options = () => ({ signal: AbortSignal.timeout(20_000) });

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

interface AProject {
  readonly orgId: OrgId;
  readonly userId: UserId;
  readonly projectId: ProjectId;
  /** In id order. */
  readonly tickets: readonly TicketId[];
}

/** A new project of a new organization, with `count` tickets the owner wrote without events. */
async function aProjectWith(count: number): Promise<AProject> {
  const { orgId, userId } = await aPopulatedOrganization(postgres.owner, ids);
  const projectId = ProjectId.generate(ids);
  await postgres.owner.query(
    "INSERT INTO projects (id, org_id, key, name) VALUES ($1, $2, 'DEPS', 'Example Project')",
    [projectId, orgId],
  );
  const tickets = Array.from({ length: count }, () => TicketId.generate(ids)).toSorted();
  await postgres.owner.query(
    `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at)
     SELECT id, $1, $2, 'Example ticket', '', 'backend', now() FROM unnest($3::uuid[]) AS id`,
    [orgId, projectId, tickets],
  );
  return { orgId, userId, projectId, tickets };
}

function ticketOf(project: AProject, index: number): TicketId {
  const ticket = project.tickets[index];
  if (ticket === undefined) {
    throw new Error(`The project has no ticket ${String(index)}.`);
  }
  return ticket;
}

/**
 * Runs one blocker change in its own transaction, as the write route does. `around` may wrap the
 * store, to pause a change at a chosen point.
 */
function change(
  kind: 'add' | 'remove',
  project: AProject,
  ticketId: TicketId,
  blockerId: TicketId,
  around: (store: BlockerStore) => BlockerStore = (store) => store,
) {
  return withOrgTransaction(
    postgres.app,
    project.orgId,
    (transaction) =>
      (kind === 'add' ? addBlocker : removeBlocker)(
        {
          clock,
          store: around(blockerStoreIn(transaction, eventStore)),
          tracer: createRecordingTracer(),
        },
        { projectId: project.projectId, ticketId, blockerId, changedBy: project.userId, traceId },
      ),
    options(),
  );
}

function inOrg<T>(orgId: OrgId, work: (transaction: OrgTransaction) => Promise<T>): Promise<T> {
  return withOrgTransaction(postgres.app, orgId, work, options());
}

/** The project's edges and the organization's blocker events, as crewboard_app sees them. */
function seenIn(project: AProject) {
  return inOrg(project.orgId, async (transaction) => {
    const runner = queryRunnerOf(transaction);
    const edges = await runner.query(
      'SELECT ticket_id, blocker_id FROM ticket_blockers WHERE project_id = $1 ORDER BY 1, 2',
      [project.projectId],
    );
    const events = await runner.query(
      "SELECT seq::int AS seq, type, payload FROM events WHERE type LIKE 'ticket.blocker_%' ORDER BY seq",
      [],
    );
    return { edges: edges.rows, events: events.rows };
  });
}

function insertEdge(project: AProject, ticketId: string, blockerId: string, orgId = project.orgId) {
  return inOrg(orgId, (transaction) =>
    queryRunnerOf(transaction).query(
      `INSERT INTO ticket_blockers (org_id, project_id, ticket_id, blocker_id, created_at)
       VALUES ($1, $2, $3, $4, now())`,
      [orgId, project.projectId, ticketId, blockerId],
    ),
  );
}

describe('blockerStoreIn', () => {
  it('stores an added blocker with its event, and deletes a removed one with its event', async () => {
    const project = await aProjectWith(2);
    const [a, b] = [ticketOf(project, 0), ticketOf(project, 1)];
    const added = await change('add', project, a, b);
    // The edit dialog somebody has open was read before this, so it is out of date.
    expect(added).toMatchObject({
      ok: true,
      value: { ticket: { revision: 2 }, blockerIds: [b], labels: [] },
    });
    const payload = {
      org_id: project.orgId,
      project_id: project.projectId,
      ticket_id: a,
      blocker_id: b,
      changed_by: project.userId,
    };
    expect(await seenIn(project)).toEqual({
      edges: [{ ticket_id: a, blocker_id: b }],
      events: [{ seq: added.ok ? added.value.eventSeq : 0, type: 'ticket.blocker_added', payload }],
    });

    const removed = await change('remove', project, a, b);
    expect(removed).toMatchObject({ ok: true, value: { blockerIds: [] } });
    expect(await seenIn(project)).toMatchObject({
      edges: [],
      events: [{ type: 'ticket.blocker_added' }, { type: 'ticket.blocker_removed', payload }],
    });
  });

  it('frees a ticket that is no draft any more, whose revision stays', async () => {
    const project = await aProjectWith(1);
    const ready = await aTicketIn(postgres.owner, ids, { ...project, status: 'Ready' });
    const blocker = ticketOf(project, 0);
    expect(await change('add', project, ready, blocker)).toMatchObject({
      ok: true,
      value: { ticket: { status: 'Ready', revision: 1 }, blockerIds: [blocker] },
    });
    expect(await change('remove', project, ready, blocker)).toMatchObject({
      ok: true,
      value: { ticket: { status: 'Ready', revision: 1 }, blockerIds: [] },
    });
  });

  it('writes nothing for a change that changes nothing, answering the latest seq', async () => {
    const project = await aProjectWith(2);
    const [a, b] = [ticketOf(project, 0), ticketOf(project, 1)];
    const added = await change('add', project, a, b);
    const before = await seenIn(project);
    await expect(change('add', project, a, b)).resolves.toEqual(added);
    await expect(change('remove', project, b, a)).resolves.toMatchObject({
      ok: true,
      value: { blockerIds: [], eventSeq: added.ok ? added.value.eventSeq : 0 },
    });
    expect(await seenIn(project)).toEqual(before);
  });

  it('refuses a blocker that closes a cycle, and one from another project or organization', async () => {
    const project = await aProjectWith(3);
    const [a, b, c] = [ticketOf(project, 0), ticketOf(project, 1), ticketOf(project, 2)];
    await change('add', project, a, b);
    await change('add', project, b, c);
    await expect(change('add', project, c, a)).resolves.toMatchObject({
      ok: false,
      error: { code: 'CycleDetected', cycle: [c, a, b, c] },
    });
    const elsewhere = await aProjectWith(1);
    await expect(change('add', project, a, ticketOf(elsewhere, 0))).resolves.toMatchObject({
      ok: false,
      error: { code: 'TicketNotFound' },
    });
    await expect(
      change('add', { ...project, projectId: elsewhere.projectId }, a, b),
    ).resolves.toMatchObject({ ok: false, error: { code: 'ProjectNotFound' } });
  });

  it('is kept within one project and off itself by the database too', async () => {
    const project = await aProjectWith(2);
    const [a, b] = [ticketOf(project, 0), ticketOf(project, 1)];
    // A ticket of another project of the same organization.
    const siblingProject = ProjectId.generate(ids);
    const siblingTicket = TicketId.generate(ids);
    await postgres.owner.query(
      "INSERT INTO projects (id, org_id, key, name) VALUES ($1, $2, 'SIBLING', 'Sibling Project')",
      [siblingProject, project.orgId],
    );
    await postgres.owner.query(
      `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at)
       VALUES ($1, $2, $3, 'Example ticket', '', 'docs', now())`,
      [siblingTicket, project.orgId, siblingProject],
    );
    await expect(insertEdge(project, a, siblingTicket)).rejects.toMatchObject({ code: '23503' });
    // A ticket of another organization's project.
    const otherOrg = await aProjectWith(1);
    await expect(insertEdge(project, a, ticketOf(otherOrg, 0))).rejects.toMatchObject({
      code: '23503',
    });
    // The project's own tickets, but filed under another organization.
    await expect(insertEdge(project, a, b, otherOrg.orgId)).rejects.toMatchObject({
      code: '23503',
    });
    await expect(insertEdge(project, a, a)).rejects.toMatchObject({ code: '23514' });
    await expect(insertEdge(project, a, b)).resolves.toBeDefined();
  });

  it('lets exactly one of two changes that together close a cycle through, waiting on the lock', async () => {
    const project = await aProjectWith(2);
    const [a, b] = [ticketOf(project, 0), ticketOf(project, 1)];
    const steps: string[] = [];
    let firstLocked = (): void => undefined;
    const firstHasTheLock = new Promise<void>((resolve) => {
      firstLocked = resolve;
    });
    const first = change('add', project, a, b, (store) => ({
      ...store,
      lockProject: async (...args) => {
        const locked = await store.lockProject(...args);
        steps.push('first locked');
        firstLocked();
        // Holds the lock long enough for the second change to be waiting on it.
        await new Promise((resolve) => setTimeout(resolve, 200));
        return locked;
      },
      add: async (...args) => {
        const added = await store.add(...args);
        steps.push('first added');
        return added;
      },
    }));
    await firstHasTheLock;
    const second = change('add', project, b, a, (store) => ({
      ...store,
      lockProject: async (...args) => {
        const locked = await store.lockProject(...args);
        steps.push('second locked');
        return locked;
      },
    }));
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toMatchObject({ ok: true });
    expect(secondResult).toMatchObject({ ok: false, error: { code: 'CycleDetected' } });
    expect(steps).toEqual(['first locked', 'first added', 'second locked']);
    expect((await seenIn(project)).edges).toEqual([{ ticket_id: a, blocker_id: b }]);
  });

  it('lets exactly one through each time two such changes race, unpaused', async () => {
    for (let round = 0; round < 10; round += 1) {
      const project = await aProjectWith(2);
      const [a, b] = [ticketOf(project, 0), ticketOf(project, 1)];
      const results = await Promise.all([
        change('add', project, a, b),
        change('add', project, b, a),
      ]);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results.filter((result) => !result.ok)).toMatchObject([
        { error: { code: 'CycleDetected' } },
      ]);
      expect((await seenIn(project)).edges).toHaveLength(1);
    }
  });

  it('adds a blocker to a 200-ticket project quickly, and prints the timings and the edges plan', async () => {
    const project = await aProjectWith(200);
    // About 360 edges, every one pointing to an older ticket, so none closes a cycle: a chain
    // through all 200, plus shortcuts of two and of five.
    const pairs: [string, string][] = [];
    for (let index = 1; index < 200; index += 1) {
      pairs.push([ticketOf(project, index), ticketOf(project, index - 1)]);
      if (index % 2 === 0) {
        pairs.push([ticketOf(project, index), ticketOf(project, index - 2)]);
      }
      if (index % 3 === 0 && index >= 5) {
        pairs.push([ticketOf(project, index), ticketOf(project, index - 5)]);
      }
    }
    await postgres.owner.query(
      `INSERT INTO ticket_blockers (org_id, project_id, ticket_id, blocker_id, created_at)
       SELECT $1, $2, ticket_id, blocker_id, now()
       FROM unnest($3::uuid[], $4::uuid[]) AS edge (ticket_id, blocker_id)`,
      [
        project.orgId,
        project.projectId,
        pairs.map(([ticketId]) => ticketId),
        pairs.map(([, blockerId]) => blockerId),
      ],
    );
    await postgres.owner.query('ANALYZE ticket_blockers');

    // The last ticket waits for 50 more of the others. Each check searches everything the new
    // blocker waits for, down the whole chain: the worst case for an accepted change.
    const timings: number[] = [];
    const last = ticketOf(project, 199);
    for (let index = 147; index < 197; index += 1) {
      const started = performance.now();
      const added = await change('add', project, last, ticketOf(project, index));
      timings.push(performance.now() - started);
      expect(added.ok).toBe(true);
    }
    const sorted = timings.toSorted((left, right) => left - right);
    const at = (fraction: number) => sorted[Math.ceil(fraction * sorted.length) - 1] ?? Infinity;
    const figures = {
      edges: pairs.length + timings.length,
      p50: at(0.5),
      p95: at(0.95),
      max: at(1),
    };
    console.log(
      `Adding a blocker to a 200-ticket project, ${String(timings.length)} runs, ` +
        `lock + load + check + insert + event + commit (ms): ` +
        `p50 ${figures.p50.toFixed(1)}, p95 ${figures.p95.toFixed(1)}, max ${figures.max.toFixed(1)}; ` +
        `${String(figures.edges)} edges`,
    );
    const plan = await postgres.owner.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN (ANALYZE, BUFFERS) ${projectEdgesSql}`,
      [project.orgId, project.projectId],
    );
    console.log(
      `EXPLAIN (ANALYZE, BUFFERS) of loading a project's edges:\n${plan.rows
        .map((row) => row['QUERY PLAN'])
        .join('\n')}`,
    );
    // A loose tripwire for noisy CI runners. The budget is 50 ms, shown by the printed figures.
    expect(figures.p95).toBeLessThan(250);
  });
});
