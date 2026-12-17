// Merging and readiness over real Postgres, as crewboard_app. Git is a stand-in here: the worker's
// tests merge in real repositories.
import { setTimeout as sleep } from 'node:timers/promises';
import {
  mergeTicket,
  startableTickets,
  type MainBranch,
  type MergeOutcome,
  type MergeTicketInput,
  type ReadinessChange,
} from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import { eventCatalogue, parseCommitId, type CommitId } from '@crewboard/domain';
import {
  RunId,
  RunnerId,
  StageJobId,
  TicketId,
  type OrgId,
  type ProjectId,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import type { DatabasePool } from '../pool.ts';
import { aPopulatedOrganization, exampleBaseCommit } from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { queryRunnerOf, withOrgTransaction, type OrgTransaction } from '../transaction.ts';
import { mergeStoreIn } from './merge-store.ts';
import { pipelineStoreIn } from './pipeline-store.ts';
import { dependentsSql, readinessReaderIn } from './readiness-reader.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(36));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const signal = () => AbortSignal.timeout(20_000);

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a value, got ${JSON.stringify(result.error)}.`);
  }
  return result.value;
}

const commitOf = (digits: string): CommitId => parsed(parseCommitId(digits.padEnd(40, '0')));
const merged: MergeOutcome = { kind: 'merged', mergeCommit: commitOf('3e46e') };
const conflicted: MergeOutcome = {
  ...{ kind: 'conflicted', mainCommit: commitOf('a11'), summary: 'Conflicts in "a.txt".' },
};

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

const mainThat = (merge: MainBranch['merge']): MainBranch => ({
  merge,
  findMerge: () => Promise.resolve(undefined),
});

interface Place {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly userId: UserId;
}

async function insertTicket({ orgId, projectId }: Place, status: string): Promise<TicketId> {
  const id = TicketId.generate(ids);
  await postgres.owner.query(
    `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at, status,
       status_since)
     VALUES ($1, $2, $3, 'Add a greeting', '', 'backend', now(), $4, now())`,
    [id, orgId, projectId, status],
  );
  return id;
}

/** A ticket in review whose only run made `commit`, and how to merge it. */
async function anApprovedTicket(place: Place, commit = commitOf('c0ffee')) {
  const ticketId = await insertTicket(place, 'InReview');
  const approved = { runId: RunId.generate(ids), commit };
  const { orgId, projectId } = place;
  const runner = await postgres.owner.query<{ id: string }>(
    'SELECT id FROM runners WHERE org_id = $1',
    [orgId],
  );
  const runnerId = parsed(RunnerId.parse(runner.rows[0]?.id ?? ''));
  /** A completed job of the run, or of another, queued after the ones before it. */
  let queued = 0;
  const addJob = async (runId: RunId, outcome: 'succeeded' | 'failed', change: CommitId | null) => {
    queued += 1;
    const result = { outcome, change: change === null ? null : { commit: change } };
    await postgres.owner.query(
      `INSERT INTO stage_jobs (
         id, org_id, project_id, ticket_id, run_id, stage, attempt, base_commit, queued_at, status,
         fencing_token, outcome, completed_by, completed_at, result
       )
       VALUES ($1, $2, $3, $4, $5, 'build', $6, $7, $8, 'completed', 1, $9, $10, now(), $11)`,
      [
        ...[StageJobId.generate(ids), orgId, projectId, ticketId, runId, queued, exampleBaseCommit],
        ...[new Date(clock.nowEpochMs() + queued), outcome, runnerId, JSON.stringify(result)],
      ],
    );
  };
  await addJob(approved.runId, 'succeeded', commit);
  const input: MergeTicketInput = {
    ...{ orgId, projectId, ticketId, traceId, approved, approvedBy: place.userId },
    from: { status: 'InReview', runId: null },
  };
  const merge = (main: MainBranch, pool: DatabasePool = postgres.app) =>
    withOrgTransaction(
      pool,
      orgId,
      (transaction) =>
        mergeTicket(
          {
            ...{ clock, ids, tracer: createRecordingTracer(), main },
            store: pipelineStoreIn(transaction, eventStore),
            merges: mergeStoreIn(transaction, eventStore),
          },
          input,
          signal(),
        ),
      { signal: signal() },
    );
  const events = async () =>
    (
      await postgres.owner.query<{ type: string; payload: unknown }>(
        `SELECT type, payload FROM events WHERE org_id = $1 AND payload ->> 'ticket_id' = $2
         ORDER BY seq`,
        [orgId, ticketId],
      )
    ).rows;
  const row = async () =>
    (
      await postgres.owner.query<Record<string, unknown>>(
        'SELECT status, run_id FROM tickets WHERE id = $1',
        [ticketId],
      )
    ).rows[0];
  return { ...place, ticketId, approved, addJob, merge, events, row };
}

const inOrg = <T>(orgId: OrgId, work: (transaction: OrgTransaction) => Promise<T>) =>
  withOrgTransaction(postgres.app, orgId, work, { signal: signal() });

describe('a merge in Postgres', () => {
  it('is recorded with its commit and event, and finishes the ticket, once', async () => {
    const ticket = await anApprovedTicket(await aPopulatedOrganization(postgres.owner, ids));
    // QA passed without a change, and a later attempt failed with one: neither is newer work.
    await ticket.addJob(RunId.generate(ids), 'succeeded', null);
    await ticket.addJob(RunId.generate(ids), 'failed', commitOf('bad'));
    const main = mainThat(() => Promise.resolve(merged));
    expect(parsed(await ticket.merge(main))).toEqual(merged);
    const again = mainThat(() => Promise.reject(new Error('merged twice')));
    expect(parsed(await ticket.merge(again))).toEqual(merged);

    expect(await ticket.row()).toMatchObject({ status: 'Done' });
    const events = await ticket.events();
    expect(events.map((event) => event.type)).toEqual([
      'ticket.merged',
      'ticket.approved',
      'ticket.done',
    ]);
    expect(events[0]?.payload).toMatchObject({
      ...{ run_id: ticket.approved.runId, approved_commit: ticket.approved.commit },
      merge_commit: commitOf('3e46e'),
    });
  });

  it('that conflicted keeps its summary out of the events, for the next build', async () => {
    const ticket = await anApprovedTicket(await aPopulatedOrganization(postgres.owner, ids));
    const report = parsed(await ticket.merge(mainThat(() => Promise.resolve(conflicted))));
    expect(report).toMatchObject({ kind: 'conflicted', mainCommit: commitOf('a11') });
    const row = await ticket.row();
    expect(row).toMatchObject({ status: 'InProgress' });
    const { runId } = ticket.approved;
    const read = (orgId: OrgId) =>
      inOrg(orgId, (transaction) => mergeStoreIn(transaction, eventStore).findMerge(runId));
    expect(await read(ticket.orgId)).toEqual({
      ...{ ...ticket.approved, projectId: ticket.projectId, ticketId: ticket.ticketId },
      ...{ outcome: conflicted, decidedAtEpochMs: clock.nowEpochMs() },
    });
    const events = await ticket.events();
    expect(events.map((event) => event.type)).toEqual(['ticket.merge_conflicted']);
    expect(events[0]?.payload).toMatchObject({ run_id: row?.['run_id'] });
    expect(JSON.stringify(events)).not.toContain('a.txt');

    const other = await aPopulatedOrganization(postgres.owner, ids);
    expect(await read(other.orgId)).toBeUndefined();
  });

  it('is refused once a later run has changed the ticket', async () => {
    const ticket = await anApprovedTicket(await aPopulatedOrganization(postgres.owner, ids));
    await ticket.addJob(RunId.generate(ids), 'succeeded', commitOf('2'));
    const never = mainThat(() => Promise.reject(new Error('git must not run')));
    expect(await ticket.merge(never)).toMatchObject({ error: { code: 'RunSuperseded' } });
  });

  it('runs alone in its repository across processes, and beside another repository’s', async () => {
    const place = await aPopulatedOrganization(postgres.owner, ids);
    const [first, second] = [
      await anApprovedTicket(place, commitOf('1')),
      await anApprovedTicket(place, commitOf('2')),
    ];
    const elsewhere = await anApprovedTicket(await aPopulatedOrganization(postgres.owner, ids));
    let [running, most] = [0, 0];
    const slow = mainThat(async () => {
      running += 1;
      most = Math.max(most, running);
      await sleep(300);
      running -= 1;
      return merged;
    });
    // Two pools stand for two workers: nothing in memory is shared between them.
    const pools = [postgres.appPool(1), postgres.appPool(1)] as const;
    const untilMerged = async (ticket: typeof first, pool: DatabasePool) => {
      let busy = 0;
      for (;;) {
        const report = parsed(await ticket.merge(slow, pool));
        if (report.kind !== 'busy') {
          return { report, busy };
        }
        busy += 1;
        await sleep(20);
      }
    };
    const both = await Promise.all([untilMerged(first, pools[0]), untilMerged(second, pools[1])]);
    expect(both.map(({ report }) => report)).toEqual([merged, merged]);
    expect(most).toBe(1);
    expect(both[0].busy + both[1].busy).toBeGreaterThan(0);

    const meanwhile = mainThat(async () => {
      expect(parsed(await elsewhere.merge(mainThat(() => Promise.resolve(merged)))).kind).toBe(
        'merged',
      );
      return merged;
    });
    const third = await anApprovedTicket(place, commitOf('3'));
    expect(parsed(await third.merge(meanwhile)).kind).toBe('merged');
  });
});

describe('readiness in Postgres', () => {
  async function aGraph() {
    const place = await aPopulatedOrganization(postgres.owner, ids);
    const { orgId, projectId } = place;
    const add = async (status: string, ...blockers: readonly TicketId[]) => {
      const id = await insertTicket(place, status);
      for (const blocker of blockers) {
        await postgres.owner.query(
          `INSERT INTO ticket_blockers (org_id, project_id, ticket_id, blocker_id, created_at)
           VALUES ($1, $2, $3, $4, now())`,
          [orgId, projectId, id, blocker],
        );
      }
      return id;
    };
    const done = async () => {
      const id = await insertTicket(place, 'InReview');
      await postgres.owner.query(
        "UPDATE tickets SET status = 'Done', approved_by = $2 WHERE id = $1",
        [...[id, place.userId]],
      );
      return id;
    };
    const startable = (kind: ReadinessChange['kind'], ticketId: TicketId, asOrg = orgId) =>
      inOrg(asOrg, (transaction) =>
        startableTickets(
          { reader: readinessReaderIn(transaction), tracer: createRecordingTracer() },
          { projectId, change: { kind, ticketId } },
        ),
      );
    return { orgId, projectId, add, done, startable };
  }

  it('answers the tickets an event can have made startable, and no others', async () => {
    const graph = await aGraph();
    const finished = await graph.done();
    const free = await graph.add('Ready');
    const dependent = await graph.add('Ready', finished);
    const waiting = await graph.add('Ready', finished, free);
    expect(await graph.startable('ticket', free)).toEqual([free]);
    expect(await graph.startable('ticket', waiting)).toEqual([]);
    expect(await graph.startable('dependents', finished)).toEqual([dependent]);
    expect(await graph.startable('dependents', free)).toEqual([]);
    const other = await aPopulatedOrganization(postgres.owner, ids);
    expect(await graph.startable('dependents', finished, other.orgId)).toEqual([]);
  });

  it('prints the plan of the dependents query, for the pull request', async () => {
    const graph = await aGraph();
    const finished = await graph.done();
    for (let n = 0; n < 200; n += 1) {
      await graph.add('Ready', finished);
    }
    await postgres.owner.query('ANALYZE ticket_blockers');
    const plan = await inOrg(graph.orgId, async (transaction) =>
      (
        await queryRunnerOf(transaction).query(`EXPLAIN (ANALYZE, BUFFERS) ${dependentsSql}`, [
          ...[graph.orgId, graph.projectId, finished],
        ])
      ).rows.map((row) => Object.values(row as Record<string, string>).join('')),
    );
    process.stdout.write(`\nEXPLAIN (ANALYZE) of a ticket's dependents:\n${plan.join('\n')}\n`);
    expect(plan.join('\n')).toContain('rows=200');
  });
});
