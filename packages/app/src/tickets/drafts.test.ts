import type { Ticket } from '@crewboard/domain';
import { OrgId, ProjectId, TicketId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { createProject } from '../projects/create-project.ts';
import {
  createInMemoryProjectStore,
  createInMemoryTickets,
  createRecordingTracer,
  type InMemoryProjectStore,
  type InMemoryTickets,
  type RecordingTracer,
} from '../testing.ts';
import { addBlocker, removeBlocker } from './blockers.ts';
import { createTicket } from './create-ticket.ts';
import { editDraft, markTicketReady } from './drafts.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(58));
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const person = UserId.generate(ids);

let projects: InMemoryProjectStore;
let tickets: InMemoryTickets;
let tracer: RecordingTracer;
let orgId: OrgId;
let projectId: ProjectId;
let draft: Ticket;
let other: Ticket;

async function aProjectIn(org: OrgId): Promise<ProjectId> {
  const created = await createProject(
    { clock, ids, store: projects, tracer: createRecordingTracer() },
    { orgId: org, createdBy: person, name: 'Example', key: 'CREW', seed: undefined, traceId },
  );
  if (!created.ok) {
    throw new Error('Expected the project to be created.');
  }
  return created.value.project.id;
}

async function aTicket(): Promise<Ticket> {
  const created = await createTicket(
    { clock, ids, store: tickets.storeIn(orgId), tracer: createRecordingTracer() },
    {
      ...{ projectId, createdBy: person, title: 'Greet people', description: '', lane: 'backend' },
      traceId,
    },
  );
  if (!created.ok) {
    throw new Error('Expected the ticket to be created.');
  }
  return created.value.ticket;
}

beforeEach(async () => {
  projects = createInMemoryProjectStore();
  tickets = createInMemoryTickets(projects);
  tracer = createRecordingTracer();
  orgId = OrgId.generate(ids);
  projectId = await aProjectIn(orgId);
  projects.readyRepositories.add(projectId);
  draft = await aTicket();
  other = await aTicket();
});

const deps = () => ({ clock, ids, store: tickets.draftStoreIn(orgId), tracer });
const eventTypes = () => (projects.events.get(orgId) ?? []).map((event) => event.type).slice(3);

function edit(change: Partial<Parameters<typeof editDraft>[1]> = {}) {
  return editDraft(deps(), {
    ...{ projectId, ticketId: draft.id, title: 'Greet people by name', description: 'Say hello.' },
    ...{ lane: 'frontend', acceptanceCriteria: ['It greets'], blockerIds: [] },
    ...{ expectedRevision: 1, editedBy: person, traceId },
    ...change,
  });
}

function ready(change: Partial<Parameters<typeof markTicketReady>[1]> = {}) {
  return markTicketReady(deps(), {
    ...{ projectId, ticketId: draft.id, expectedRevision: 1, readiedBy: person, traceId },
    ...change,
  });
}

describe('editDraft', () => {
  it('replaces the text and the blockers, and raises the revision', async () => {
    const edited = await edit({ blockerIds: [other.id] });
    expect(edited).toMatchObject({
      ok: true,
      value: {
        ticket: {
          ...{ status: 'Draft', title: 'Greet people by name', description: 'Say hello.' },
          ...{ lane: 'frontend', acceptanceCriteria: ['It greets'], revision: 2 },
        },
        blockerIds: [other.id],
        eventSeq: 5,
      },
    });
    expect(tickets.tickets.find((ticket) => ticket.id === draft.id)).toMatchObject({ revision: 2 });
    expect(eventTypes()).toEqual(['ticket.edited', 'ticket.blocker_added']);
    expect(tracer.spans.map((span) => span.name)).toEqual(['app.editDraft']);
  });

  it('removes a blocker that is left out', async () => {
    await edit({ blockerIds: [other.id] });
    const freed = await edit({ expectedRevision: 2 });
    expect(freed).toMatchObject({ ok: true, value: { blockerIds: [] } });
    expect(eventTypes().slice(2)).toEqual(['ticket.edited', 'ticket.blocker_removed']);
  });

  it('records nothing when nothing changes, answering the latest seq', async () => {
    await edit();
    const again = await edit({ expectedRevision: 2 });
    expect(again).toMatchObject({ ok: true, value: { ticket: { revision: 2 }, eventSeq: 4 } });
    expect(eventTypes()).toEqual(['ticket.edited']);
  });

  it('tells the second of two people instead of overwriting the first', async () => {
    await edit();
    const second = await edit({ title: 'Something else' });
    expect(second).toMatchObject({ ok: false, error: { code: 'TicketChanged' } });
    expect(tickets.tickets.find((ticket) => ticket.id === draft.id)?.title).toBe(
      'Greet people by name',
    );
  });

  it('refuses an edit made before a blocker was added on its own route', async () => {
    await addBlocker(
      { clock, store: tickets.blockerStoreIn(orgId), tracer },
      { projectId, ticketId: draft.id, blockerId: other.id, changedBy: person, traceId },
    );
    expect(await edit()).toMatchObject({ ok: false, error: { code: 'TicketChanged' } });
    expect(tickets.blockers.get(draft.id)).toEqual(new Set([other.id]));
  });

  it('refuses a ticket that is Ready with TicketNotDraft', async () => {
    await ready();
    expect(await edit()).toMatchObject({ ok: false, error: { code: 'TicketNotDraft' } });
  });

  it('refuses a blocker the project lacks, naming it, and stores nothing', async () => {
    const missing = TicketId.generate(ids);
    expect(await edit({ blockerIds: [missing] })).toEqual({
      ok: false,
      error: { code: 'TicketNotFound', message: `The project has no ticket ${missing}.` },
    });
    expect(eventTypes()).toEqual([]);
  });

  it('refuses a cycle, a missing ticket and another organization’s project', async () => {
    await edit({ blockerIds: [other.id] });
    expect(await edit({ ticketId: other.id, blockerIds: [draft.id] })).toMatchObject({
      ok: false,
      error: { code: 'CycleDetected' },
    });
    expect(await edit({ ticketId: TicketId.generate(ids) })).toMatchObject({
      ok: false,
      error: { code: 'TicketNotFound' },
    });
    const elsewhere = await aProjectIn(OrgId.generate(ids));
    expect(await edit({ projectId: elsewhere })).toMatchObject({
      ok: false,
      error: { code: 'ProjectNotFound' },
    });
  });
});

describe('markTicketReady', () => {
  it('moves the draft to Ready with the event a planned ticket has', async () => {
    const marked = await ready();
    expect(marked).toMatchObject({
      ok: true,
      value: { ticket: { status: 'Ready', readyAtEpochMs: clock.nowEpochMs() }, eventSeq: 4 },
    });
    expect(eventTypes()).toEqual(['ticket.marked_ready']);
    expect(tracer.spans.map((span) => span.name)).toEqual(['app.markTicketReady']);
  });

  it('may wait for blockers, which it keeps', async () => {
    await edit({ blockerIds: [other.id] });
    expect(await ready({ expectedRevision: 2 })).toMatchObject({
      ok: true,
      value: { ticket: { status: 'Ready' }, blockerIds: [other.id] },
    });
  });

  it('refuses text the person has not seen with TicketChanged', async () => {
    await edit();
    expect(await ready()).toMatchObject({ ok: false, error: { code: 'TicketChanged' } });
    expect(eventTypes()).toEqual(['ticket.edited']);
  });

  it('refuses a second time, for the ticket is no draft any more', async () => {
    await ready();
    expect(await ready()).toMatchObject({ ok: false });
    expect(eventTypes()).toEqual(['ticket.marked_ready']);
  });

  it('refuses while the project’s repository is not ready', async () => {
    projects.readyRepositories.clear();
    expect(await ready()).toMatchObject({ ok: false, error: { code: 'RepositoryNotReady' } });
    expect(eventTypes()).toEqual([]);
  });

  it('refuses a missing ticket and a missing project', async () => {
    expect(await ready({ ticketId: TicketId.generate(ids) })).toMatchObject({
      ok: false,
      error: { code: 'TicketNotFound' },
    });
    expect(await ready({ projectId: ProjectId.generate(ids) })).toMatchObject({
      ok: false,
      error: { code: 'ProjectNotFound' },
    });
  });
});

describe('removeBlocker on a ticket marked Ready', () => {
  it('frees it, and leaves its revision', async () => {
    const blockers = { clock, store: tickets.blockerStoreIn(orgId), tracer };
    const link = {
      ...{ projectId, ticketId: draft.id, blockerId: other.id, changedBy: person, traceId },
    };
    await addBlocker(blockers, link);
    const ready = await markTicketReady(deps(), {
      ...{ projectId, ticketId: draft.id, expectedRevision: 2, readiedBy: person, traceId },
    });
    expect(ready).toMatchObject({ ok: true, value: { ticket: { status: 'Ready', revision: 2 } } });
    await expect(removeBlocker(blockers, link)).resolves.toMatchObject({
      ok: true,
      value: { ticket: { status: 'Ready', revision: 2 }, blockerIds: [] },
    });
  });
});
