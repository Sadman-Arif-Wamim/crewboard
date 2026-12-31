import type { Ticket } from '@crewboard/domain';
import { OrgId, ProjectId, TicketId, UserId } from '@crewboard/kernel';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { maxPageSize } from '../paging.ts';
import { createProject } from '../projects/create-project.ts';
import {
  createInMemoryProjectStore,
  createInMemoryTicketReader,
  createInMemoryTickets,
  createRecordingTracer,
  type InMemoryProjectStore,
  type InMemoryTickets,
  type RecordingTracer,
} from '../testing.ts';
import { addBlocker } from './blockers.ts';
import { createTicket } from './create-ticket.ts';
import type { TicketReader } from './ports.ts';
import { getTicket, listTickets } from './read-tickets.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(45));
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
/** A caller's signal that never aborts. */
const { signal } = createManualCancellation();

let projects: InMemoryProjectStore;
let tickets: InMemoryTickets;
let reader: TicketReader;
let tracer: RecordingTracer;
let orgId: OrgId;
let projectId: ProjectId;

async function aProjectIn(org: OrgId): Promise<ProjectId> {
  const created = await createProject(
    { clock, ids, store: projects, tracer: createRecordingTracer() },
    {
      orgId: org,
      createdBy: UserId.generate(ids),
      name: 'Example Project',
      key: `P${String(projects.projects.length)}`,
      seed: undefined,
      traceId,
    },
  );
  if (!created.ok) {
    throw new Error('Expected the project to be created.');
  }
  return created.value.project.id;
}

/** Creates `count` tickets in the project, returning them in id order. */
async function someTickets(
  count: number,
  where: { orgId: OrgId; projectId: ProjectId } = { orgId, projectId },
): Promise<readonly Ticket[]> {
  const created: Ticket[] = [];
  for (let index = 0; index < count; index += 1) {
    const result = await createTicket(
      { clock, ids, store: tickets.storeIn(where.orgId), tracer: createRecordingTracer() },
      {
        projectId: where.projectId,
        createdBy: UserId.generate(ids),
        title: `Example ticket ${String(index)}`,
        description: '',
        lane: 'backend',
        traceId,
      },
    );
    if (!result.ok) {
      throw new Error('Expected the ticket to be created.');
    }
    created.push(result.value.ticket);
  }
  // Tickets made in the same millisecond have random IDs, so id order is the order to expect.
  return created.toSorted((left, right) => (left.id < right.id ? -1 : 1));
}

/** Makes `ticket` wait for `blocker`, failing the test if that is refused. */
async function waitFor(ticket: Ticket | undefined, blocker: Ticket | undefined): Promise<void> {
  if (ticket === undefined || blocker === undefined) {
    throw new Error('Expected two tickets.');
  }
  const added = await addBlocker(
    { clock, store: tickets.blockerStoreIn(orgId), tracer: createRecordingTracer() },
    {
      projectId,
      ticketId: ticket.id,
      blockerId: blocker.id,
      changedBy: UserId.generate(ids),
      traceId,
    },
  );
  if (!added.ok) {
    throw new Error(`Expected the blocker to be added: ${added.error.code}`);
  }
}

beforeEach(async () => {
  projects = createInMemoryProjectStore();
  tickets = createInMemoryTickets(projects);
  reader = createInMemoryTicketReader(projects, tickets);
  tracer = createRecordingTracer();
  orgId = OrgId.generate(ids);
  projectId = await aProjectIn(orgId);
});

function list(input: { afterId?: TicketId; limit?: number; projectId?: ProjectId } = {}) {
  return listTickets(
    { reader, tracer },
    {
      orgId,
      projectId: input.projectId ?? projectId,
      afterId: input.afterId,
      limit: input.limit ?? 2,
    },
    signal,
  );
}

describe('listTickets', () => {
  it('returns a page, the ID the next starts after, and the organization’s event seq', async () => {
    const all = await someTickets(3);
    // The project's event is 1; the tickets' are 2 to 4.
    await expect(list()).resolves.toEqual({
      ok: true,
      value: {
        tickets: all.slice(0, 2),
        nextAfterId: all[1]?.id,
        blockers: new Map(),
        labels: new Map(),
        waiting: new Map(),
        eventSeq: 4,
      },
    });
  });

  it('carries what each ticket on the page waits for, and nothing about the next page', async () => {
    const [first, second, third] = await someTickets(3);
    await waitFor(first, third);
    await waitFor(first, second);
    await waitFor(third, second);
    const page = await list();
    expect(page.ok && page.value.blockers).toEqual(new Map([[first?.id, [second?.id, third?.id]]]));
    expect(page.ok && page.value.eventSeq).toBe(7);
  });

  it('carries the labels of the tickets on the page', async () => {
    const labelled: TicketId[] = [];
    for (const labels of [['bug', 'API'], [], ['bug']]) {
      const created = await createTicket(
        { clock, ids, store: tickets.storeIn(orgId), tracer: createRecordingTracer() },
        {
          ...{ projectId, createdBy: UserId.generate(ids), title: 'Example', description: '' },
          ...{ lane: 'backend', labels, traceId },
        },
      );
      if (!created.ok) {
        throw new Error('Expected the ticket to be created.');
      }
      labelled.push(created.value.ticket.id);
    }
    const [first, , third] = labelled;
    const page = await list({ limit: 3 });
    expect(page.ok && page.value.labels).toEqual(
      new Map([
        [first, ['API', 'bug']],
        [third, ['bug']],
      ]),
    );
  });

  it('follows the pages to every ticket exactly once, ending without a next ID', async () => {
    const all = await someTickets(5);
    const seen: Ticket[] = [];
    let afterId: TicketId | undefined;
    for (;;) {
      const page = await list(afterId === undefined ? {} : { afterId });
      if (!page.ok) {
        throw new Error('Expected a page.');
      }
      seen.push(...page.value.tickets);
      if (page.value.nextAfterId === undefined) {
        break;
      }
      afterId = page.value.nextAfterId;
    }
    expect(seen).toEqual(all);
  });

  it('returns an empty last page for a project with no tickets', async () => {
    await expect(list()).resolves.toEqual({
      ok: true,
      value: {
        ...{ tickets: [], blockers: new Map(), labels: new Map(), waiting: new Map() },
        eventSeq: 1,
      },
    });
  });

  it('shows only the project’s own tickets', async () => {
    const otherProject = await aProjectIn(orgId);
    await someTickets(2, { orgId, projectId: otherProject });
    const own = await someTickets(1);
    await expect(list({ limit: 10 })).resolves.toMatchObject({ ok: true, value: { tickets: own } });
  });

  it.each([
    ['a project the organization does not have', () => Promise.resolve(ProjectId.generate(ids))],
    ['another organization’s project', () => aProjectIn(OrgId.generate(ids))],
  ])('refuses %s with ProjectNotFound', async (_case, project) => {
    const result = await list({ projectId: await project() });
    expect(result).toMatchObject({ ok: false, error: { code: 'ProjectNotFound' } });
    expect(tracer.spans).toEqual([
      {
        name: 'app.listTickets',
        attributes: { 'crewboard.error.code': 'ProjectNotFound' },
        exception: undefined,
        failed: false,
      },
    ]);
  });

  it('accepts the largest page size', async () => {
    await someTickets(1);
    await expect(list({ limit: maxPageSize })).resolves.toMatchObject({ ok: true });
  });

  it.each([0, maxPageSize + 1])(
    'refuses a page size of %d as a bug in the caller',
    async (limit) => {
      await expect(list({ limit })).rejects.toThrow(RangeError);
    },
  );

  it('rejects when its signal has aborted, marking its span as failed', async () => {
    const reason = new Error('the request ended');
    const cancellation = createManualCancellation();
    cancellation.cancel(reason);
    await expect(
      listTickets(
        { reader, tracer },
        { orgId, projectId, afterId: undefined, limit: 2 },
        cancellation.signal,
      ),
    ).rejects.toBe(reason);
    expect(tracer.spans).toMatchObject([{ name: 'app.listTickets', failed: true }]);
  });
});

describe('getTicket', () => {
  function get(input: { projectId?: ProjectId; ticketId: TicketId }) {
    return getTicket(
      { reader, tracer },
      { orgId, projectId: input.projectId ?? projectId, ticketId: input.ticketId },
      signal,
    );
  }

  it('returns the ticket and the organization’s event seq, in an app.getTicket span', async () => {
    const [ticket] = await someTickets(1);
    if (ticket === undefined) {
      throw new Error('Expected a ticket.');
    }
    await expect(get({ ticketId: ticket.id })).resolves.toEqual({
      ok: true,
      value: { ticket, blockerIds: [], labels: [], waiting: new Map(), eventSeq: 2 },
    });
    expect(tracer.spans.map((span) => span.name)).toEqual(['app.getTicket']);
  });

  it('returns what the ticket waits for, in id order', async () => {
    const [first, second, third] = await someTickets(3);
    await waitFor(first, third);
    await waitFor(first, second);
    await expect(get({ ticketId: first?.id ?? TicketId.generate(ids) })).resolves.toMatchObject({
      ok: true,
      value: { blockerIds: [second?.id, third?.id], eventSeq: 6 },
    });
  });

  it('refuses a ticket the project does not have with TicketNotFound', async () => {
    await expect(get({ ticketId: TicketId.generate(ids) })).resolves.toMatchObject({
      ok: false,
      error: { code: 'TicketNotFound' },
    });
  });

  it('refuses a ticket of another of the organization’s projects with TicketNotFound', async () => {
    const otherProject = await aProjectIn(orgId);
    const [ticket] = await someTickets(1, { orgId, projectId: otherProject });
    await expect(get({ ticketId: ticket?.id ?? TicketId.generate(ids) })).resolves.toMatchObject({
      ok: false,
      error: { code: 'TicketNotFound' },
    });
  });

  it('refuses another organization’s project with ProjectNotFound, ticket or not', async () => {
    const otherOrg = OrgId.generate(ids);
    const otherProject = await aProjectIn(otherOrg);
    const [ticket] = await someTickets(1, { orgId: otherOrg, projectId: otherProject });
    await expect(
      get({ projectId: otherProject, ticketId: ticket?.id ?? TicketId.generate(ids) }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'ProjectNotFound' } });
  });
});
