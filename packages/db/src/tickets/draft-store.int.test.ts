import { createTicket, editDraft, markTicketReady, type DraftStore } from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import { eventCatalogue, TicketStatus } from '@crewboard/domain';
import type { OrgId, ProjectId, TicketId, UserId } from '@crewboard/kernel';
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
import { queryRunnerOf, withOrgTransaction } from '../transaction.ts';
import { draftStoreIn } from './draft-store.ts';
import { ticketStoreIn } from './ticket-store.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(58));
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

interface Draft {
  readonly orgId: OrgId;
  readonly userId: UserId;
  readonly projectId: ProjectId;
  readonly ticketId: TicketId;
  /** Two more drafts of the project. */
  readonly others: readonly [TicketId, TicketId];
}

async function aDraft(): Promise<Draft> {
  const org = await aPopulatedOrganization(postgres.owner, ids);
  const next = () => aTicketIn(postgres.owner, ids, { ...org, status: 'Draft' });
  return { ...org, ticketId: await next(), others: [await next(), await next()] };
}

type Around = (store: DraftStore) => DraftStore;
const asIs: Around = (store) => store;

/** Edits the draft in a transaction of its own, as the route does. `around` may pause it. */
function edit(
  draft: Draft,
  change: Partial<Parameters<typeof editDraft>[1]> = {},
  around: Around = asIs,
) {
  return withOrgTransaction(
    postgres.app,
    draft.orgId,
    (transaction) =>
      editDraft(
        {
          ...{ clock, ids, tracer: createRecordingTracer() },
          store: around(draftStoreIn(transaction, eventStore)),
        },
        {
          ...{ projectId: draft.projectId, ticketId: draft.ticketId, traceId },
          ...{ title: 'Greet people', description: 'Say “hello”.', lane: 'frontend' },
          ...{ acceptanceCriteria: ['It greets, once', 'It says "bye"'], blockerIds: [] },
          ...{ expectedRevision: 1, editedBy: draft.userId },
          ...change,
        },
      ),
    options(),
  );
}

function markReady(draft: Draft, expectedRevision = 1, around: Around = asIs) {
  return withOrgTransaction(
    postgres.app,
    draft.orgId,
    (transaction) =>
      markTicketReady(
        {
          ...{ clock, ids, tracer: createRecordingTracer() },
          store: around(draftStoreIn(transaction, eventStore)),
        },
        {
          ...{ projectId: draft.projectId, ticketId: draft.ticketId, traceId },
          ...{ expectedRevision, readiedBy: draft.userId },
        },
      ),
    options(),
  );
}

/** Creates another ticket of the draft's project, as the route does. */
function createWaitingFor(draft: Draft, blockerIds: readonly TicketId[]) {
  return withOrgTransaction(
    postgres.app,
    draft.orgId,
    (transaction) =>
      createTicket(
        {
          ...{ clock, ids, tracer: createRecordingTracer() },
          store: ticketStoreIn(transaction, eventStore),
        },
        {
          ...{ projectId: draft.projectId, createdBy: draft.userId, traceId, blockerIds },
          ...{ title: 'Say goodbye', description: '', lane: 'backend' },
        },
      ),
    options(),
  );
}

/** The draft's row, what it waits for and the organization's events, as crewboard_app sees them. */
function seen({ orgId, ticketId }: Draft) {
  return withOrgTransaction(
    postgres.app,
    orgId,
    async (transaction) => {
      const runner = queryRunnerOf(transaction);
      const tickets = await runner.query(
        `SELECT title, description, lane, acceptance_criteria, revision, status, status_since
         FROM tickets WHERE id = $1`,
        [ticketId],
      );
      const blockers = await runner.query(
        'SELECT blocker_id FROM ticket_blockers WHERE ticket_id = $1 ORDER BY blocker_id',
        [ticketId],
      );
      const events = await runner.query('SELECT type, actor, payload FROM events ORDER BY seq', []);
      return { ticket: tickets.rows[0], blockers: blockers.rows, events: events.rows };
    },
    options(),
  );
}

describe('draftStoreIn', () => {
  it('stores an edit with its events, which hold the names of the fields and no text', async () => {
    const draft = await aDraft();
    const [first, second] = draft.others;
    expect((await edit(draft, { blockerIds: [first] })).ok).toBe(true);
    const edited = await edit(draft, { blockerIds: [second], expectedRevision: 2, title: 'Bye' });
    expect(edited).toMatchObject({ ok: true, value: { blockerIds: [second], eventSeq: 5 } });

    const { ticket, blockers, events } = await seen(draft);
    expect(ticket).toEqual({
      ...{ title: 'Bye', description: 'Say “hello”.', lane: 'frontend', status: 'Draft' },
      acceptance_criteria: ['It greets, once', 'It says "bye"'],
      ...{ revision: 3, status_since: null },
    });
    expect(blockers).toEqual([{ blocker_id: second }]);
    const where = { org_id: draft.orgId, project_id: draft.projectId, ticket_id: draft.ticketId };
    const actor = { kind: 'user', user_id: draft.userId };
    const fields = ['title', 'description', 'lane', 'acceptance_criteria', 'blockers'];
    const change = { ...where, changed_by: draft.userId };
    expect(events).toEqual([
      { type: 'ticket.edited', actor, payload: { ...where, edited_by: draft.userId, fields } },
      { type: 'ticket.blocker_added', actor, payload: { ...change, blocker_id: first } },
      {
        ...{ type: 'ticket.edited', actor },
        payload: { ...where, edited_by: draft.userId, fields: ['title', 'blockers'] },
      },
      { type: 'ticket.blocker_removed', actor, payload: { ...change, blocker_id: first } },
      { type: 'ticket.blocker_added', actor, payload: { ...change, blocker_id: second } },
    ]);
  });

  it('marks a draft Ready with one event, whose actor is the person', async () => {
    const draft = await aDraft();
    expect(await markReady(draft)).toMatchObject({ ok: true, value: { eventSeq: 1 } });
    const { ticket, events } = await seen(draft);
    expect(ticket).toMatchObject({
      ...{ status: 'Ready', revision: 1, status_since: new Date(clock.nowEpochMs()) },
    });
    expect(events).toEqual([
      {
        type: 'ticket.marked_ready',
        actor: { kind: 'user', user_id: draft.userId },
        payload: { org_id: draft.orgId, project_id: draft.projectId, ticket_id: draft.ticketId },
      },
    ]);
  });

  it('refuses another organization’s draft as if its project did not exist', async () => {
    const [own, other] = [await aDraft(), await aDraft()];
    const theirs = { ...other, orgId: own.orgId };
    expect(await edit(theirs)).toMatchObject({ ok: false, error: { code: 'ProjectNotFound' } });
    expect(await markReady(theirs)).toMatchObject({
      ...{ ok: false, error: { code: 'ProjectNotFound' } },
    });
    expect((await seen(other)).events).toEqual([]);
  });
});

/** Holds a change's locks until `release`, and says when it has them. */
function aPause() {
  let locked = (): void => undefined;
  let release = (): void => undefined;
  const hasLocked = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const around: Around = (store) => ({
    ...store,
    lockForEdit: async (...args) => {
      const result = await store.lockForEdit(...args);
      locked();
      await released;
      return result;
    },
    lockTicket: async (...args) => {
      const result = await store.lockTicket(...args);
      locked();
      await released;
      return result;
    },
  });
  return {
    around,
    hasLocked,
    release: () => {
      release();
    },
  };
}

/** Whether `work` is still running after long enough to have finished, had nothing held it. */
async function isWaiting(work: Promise<unknown>): Promise<boolean> {
  const waiting = new Promise<'waiting'>((resolve) =>
    setTimeout(() => {
      resolve('waiting');
    }, 200),
  );
  return (await Promise.race([work, waiting])) === 'waiting';
}

describe('two people who change a draft at once', () => {
  it('waits for the first edit, then tells the second instead of overwriting it', async () => {
    const draft = await aDraft();
    const pause = aPause();
    const first = edit(draft, { title: 'First' }, pause.around);
    await pause.hasLocked;
    const second = edit(draft, { title: 'Second' });
    expect(await isWaiting(second)).toBe(true);
    pause.release();
    expect(await first).toMatchObject({ ok: true });
    expect(await second).toMatchObject({ ok: false, error: { code: 'TicketChanged' } });
    expect((await seen(draft)).ticket).toMatchObject({ title: 'First', revision: 2 });
  });

  it('refuses to mark Ready a text that an edit was changing', async () => {
    const draft = await aDraft();
    const pause = aPause();
    const editing = edit(draft, {}, pause.around);
    await pause.hasLocked;
    const ready = markReady(draft);
    expect(await isWaiting(ready)).toBe(true);
    pause.release();
    expect(await editing).toMatchObject({ ok: true });
    expect(await ready).toMatchObject({ ok: false, error: { code: 'TicketChanged' } });
    expect((await seen(draft)).ticket).toMatchObject({ status: 'Draft', revision: 2 });
  });

  it('refuses an edit of a draft that was being marked Ready', async () => {
    const draft = await aDraft();
    const pause = aPause();
    const ready = markReady(draft, 1, pause.around);
    await pause.hasLocked;
    const editing = edit(draft);
    expect(await isWaiting(editing)).toBe(true);
    pause.release();
    expect(await ready).toMatchObject({ ok: true });
    expect(await editing).toMatchObject({ ok: false, error: { code: 'TicketNotDraft' } });
    expect((await seen(draft)).ticket).toMatchObject({ title: 'Example ticket', status: 'Ready' });
  });

  it('lets exactly one through each time an edit and Ready race, unpaused', async () => {
    for (let round = 0; round < 10; round += 1) {
      const draft = await aDraft();
      const results = await Promise.all([edit(draft), markReady(draft)]);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      const { ticket, events } = await seen(draft);
      expect(ticket).toMatchObject(
        results[0].ok
          ? { title: 'Greet people', status: 'Draft' }
          : { title: 'Example ticket', status: 'Ready' },
      );
      expect(events).toHaveLength(1);
    }
  });
});

// A move locks its ticket, then the event log. So a link to that ticket has to lock it before the
// event log too, or each waits for what the other holds and Postgres ends one of them.
describe('a ticket made to wait for one that is moving', () => {
  it.each([
    ['an edit', (draft: Draft, blockerIds: readonly TicketId[]) => edit(draft, { blockerIds })],
    ['a new ticket', createWaitingFor],
  ])('lets both through when it is %s', async (_case, link) => {
    const draft = await aDraft();
    const [moving, other] = draft.others;
    const pause = aPause();
    const move = markReady({ ...draft, ticketId: moving }, 1, pause.around);
    await pause.hasLocked;
    const linking = link(draft, [other, moving]);
    expect(await isWaiting(linking)).toBe(true);
    pause.release();
    expect((await Promise.all([move, linking])).map((result) => result.ok)).toEqual([true, true]);
  });
});

describe('the database, whoever writes to it', () => {
  // The rule in the database (0040): the builder and QA work from the same text.
  it('changes a ticket’s text only while it is a draft', async () => {
    const org = await aPopulatedOrganization(postgres.owner, ids);
    const changes = {
      title: "'Renamed'",
      description: "'Changed'",
      lane: "'infra'",
      acceptance_criteria: "'{New}'",
    };
    for (const status of Object.values(TicketStatus)) {
      const ticketId = await aTicketIn(postgres.owner, ids, { ...org, status });
      for (const [column, value] of Object.entries(changes)) {
        const change = postgres.owner.query(
          `UPDATE tickets SET ${column} = ${value} WHERE id = $1 RETURNING id`,
          [ticketId],
        );
        if (status === 'Draft') {
          expect((await change).rows, column).toHaveLength(1);
        } else {
          await expect(change, `${column} of ${status}`).rejects.toMatchObject({
            ...{ code: '23514', constraint: 'tickets_text_change' },
          });
        }
      }
    }
  });

  it('refuses a new text in the same statement that marks the draft Ready', async () => {
    const draft = await aDraft();
    const both = postgres.owner.query(
      "UPDATE tickets SET title = 'Renamed', status = 'Ready', status_since = now() WHERE id = $1",
      [draft.ticketId],
    );
    await expect(both).rejects.toMatchObject({ constraint: 'tickets_text_change' });
  });

  it.each([
    ['eleven criteria', Array.from({ length: 11 }, () => 'One')],
    ['a missing criterion', ['One', null]],
    ['more text than ten of the longest', ['a'.repeat(2_001)]],
  ])('refuses %s', async (_case, criteria) => {
    const draft = await aDraft();
    const change = postgres.owner.query(
      'UPDATE tickets SET acceptance_criteria = $2 WHERE id = $1',
      [draft.ticketId, criteria],
    );
    await expect(change).rejects.toMatchObject({
      ...{ code: '23514', constraint: 'tickets_acceptance_criteria_check' },
    });
  });
});
