import { EventId, OrgId, ProjectId, UserId, type TicketId } from '@crewboard/kernel';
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
  createInMemoryTicketHistory,
  createInMemoryTickets,
  createRecordingTracer,
  type InMemoryProjectStore,
  type InMemoryTicketHistory,
  type InMemoryTickets,
  type RecordingTracer,
} from '../testing.ts';
import { createTicket } from './create-ticket.ts';
import type { HistoryEvent } from './ports.ts';
import { readTicketHistory } from './ticket-history.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(49));
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
/** A caller's signal that never aborts. */
const { signal } = createManualCancellation();

let projects: InMemoryProjectStore;
let tickets: InMemoryTickets;
let history: InMemoryTicketHistory;
let tracer: RecordingTracer;
let orgId: OrgId;
let projectId: ProjectId;
let ticketId: TicketId;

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

async function aTicketIn(org: OrgId, project: ProjectId): Promise<TicketId> {
  const created = await createTicket(
    { clock, ids, store: tickets.storeIn(org), tracer: createRecordingTracer() },
    {
      projectId: project,
      createdBy: UserId.generate(ids),
      title: 'Add a health endpoint',
      description: '',
      lane: 'backend',
      traceId,
    },
  );
  if (!created.ok) {
    throw new Error('Expected the ticket to be created.');
  }
  return created.value.ticket.id;
}

/** Files events with the given seqs under the ticket, in the order given. */
function eventsAt(seqs: readonly number[], about: TicketId = ticketId, org: OrgId = orgId) {
  const made = seqs.map((seq): HistoryEvent => ({
    id: EventId.generate(ids),
    seq,
    type: 'ticket.blocker_added',
    version: 1,
    occurredAt: new Date(clock.nowEpochMs()).toISOString(),
    actor: { kind: 'system', component: 'test' },
    traceId,
    payload: { ticket_id: about },
  }));
  history.entries.push(...made.map((event) => ({ orgId: org, ticketId: about, event })));
  return made;
}

function read(input: { beforeSeq?: number; limit?: number; ticket?: TicketId } = {}) {
  return readTicketHistory(
    { reader: history, tracer },
    {
      orgId,
      projectId,
      ticketId: input.ticket ?? ticketId,
      beforeSeq: input.beforeSeq,
      limit: input.limit ?? 50,
    },
    signal,
  );
}

beforeEach(async () => {
  projects = createInMemoryProjectStore();
  tickets = createInMemoryTickets(projects);
  history = createInMemoryTicketHistory(projects, tickets);
  tracer = createRecordingTracer();
  orgId = OrgId.generate(ids);
  projectId = await aProjectIn(orgId);
  ticketId = await aTicketIn(orgId, projectId);
});

describe('readTicketHistory', () => {
  it('reads the ticket’s events newest first, with the event seq of its snapshot', async () => {
    eventsAt([4, 9, 6]);
    const page = await read();
    expect(page.ok && page.value.events.map((event) => event.seq)).toEqual([9, 6, 4]);
    expect(page.ok && page.value.eventSeq).toBe(2);
    expect(page.ok && 'nextBeforeSeq' in page.value).toBe(false);
  });

  it('pages back in time, ending without a cursor', async () => {
    eventsAt([1, 2, 3, 4, 5]);
    const first = await read({ limit: 2 });
    expect(first.ok && first.value.events.map((event) => event.seq)).toEqual([5, 4]);
    expect(first.ok && first.value.nextBeforeSeq).toBe(4);

    const second = await read({ limit: 2, beforeSeq: 4 });
    expect(second.ok && second.value.events.map((event) => event.seq)).toEqual([3, 2]);
    expect(second.ok && second.value.nextBeforeSeq).toBe(2);

    const last = await read({ limit: 2, beforeSeq: 2 });
    expect(last.ok && last.value.events.map((event) => event.seq)).toEqual([1]);
    expect(last.ok && 'nextBeforeSeq' in last.value).toBe(false);
  });

  it('starts the next page before the oldest event on this one', async () => {
    eventsAt([1, 2, 3, 4, 5]);
    const page = await read({ limit: 3 });
    expect(page.ok && page.value.nextBeforeSeq).toBe(3);
  });

  it('gives a full last page no cursor', async () => {
    eventsAt([1, 2]);
    const page = await read({ limit: 2 });
    expect(page.ok && page.value.events).toHaveLength(2);
    expect(page.ok && 'nextBeforeSeq' in page.value).toBe(false);
  });

  it('reads an empty history for a ticket with no events', async () => {
    const page = await read();
    expect(page).toEqual({ ok: true, value: { events: [], eventSeq: 2 } });
  });

  it('leaves out the events of other tickets and other organizations', async () => {
    const other = await aTicketIn(orgId, projectId);
    eventsAt([7], other);
    eventsAt([8], ticketId, OrgId.generate(ids));
    const [own] = eventsAt([3]);
    const page = await read();
    expect(page.ok && page.value.events).toEqual([own]);
  });

  it('refuses a ticket the project lacks, and a project the organization lacks', async () => {
    const elsewhere = await aTicketIn(orgId, await aProjectIn(orgId));
    expect(await read({ ticket: elsewhere })).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'TicketNotFound' }) as unknown,
    });
    projectId = ProjectId.generate(ids);
    expect(await read()).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'ProjectNotFound' }) as unknown,
    });
  });

  it.each([0, maxPageSize + 1, 1.5])('refuses a page size of %d as a bug', async (limit) => {
    await expect(read({ limit })).rejects.toThrow(RangeError);
  });

  it('runs in its own span', async () => {
    await read();
    expect(tracer.spans.map((span) => span.name)).toEqual(['app.readTicketHistory']);
  });
});
