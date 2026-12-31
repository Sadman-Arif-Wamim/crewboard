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

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(46));
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const changedBy = UserId.generate(ids);

let projects: InMemoryProjectStore;
let tickets: InMemoryTickets;
let tracer: RecordingTracer;
let orgId: OrgId;
let projectId: ProjectId;
let a: Ticket;
let b: Ticket;
let c: Ticket;

async function aProjectIn(org: OrgId): Promise<ProjectId> {
  const created = await createProject(
    { clock, ids, store: projects, tracer: createRecordingTracer() },
    {
      orgId: org,
      createdBy: changedBy,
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

async function aTicketIn(org: OrgId, project: ProjectId): Promise<Ticket> {
  const created = await createTicket(
    { clock, ids, store: tickets.storeIn(org), tracer: createRecordingTracer() },
    {
      projectId: project,
      createdBy: changedBy,
      title: 'Example ticket',
      description: '',
      lane: 'backend',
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
  [a, b, c] = [
    await aTicketIn(orgId, projectId),
    await aTicketIn(orgId, projectId),
    await aTicketIn(orgId, projectId),
  ].toSorted((left, right) => (left.id < right.id ? -1 : 1)) as [Ticket, Ticket, Ticket];
});

function input(ticketId: TicketId, blockerId: TicketId, project: ProjectId = projectId) {
  return { projectId: project, ticketId, blockerId, changedBy, traceId };
}

function deps() {
  return { clock, store: tickets.blockerStoreIn(orgId), tracer };
}

function add(ticketId: TicketId, blockerId: TicketId, project?: ProjectId) {
  return addBlocker(deps(), input(ticketId, blockerId, project));
}

function remove(ticketId: TicketId, blockerId: TicketId, project?: ProjectId) {
  return removeBlocker(deps(), input(ticketId, blockerId, project));
}

const eventTypes = () => (projects.events.get(orgId) ?? []).map((event) => event.type);

describe('addBlocker', () => {
  it('makes the ticket wait for the blocker and records ticket.blocker_added', async () => {
    // The project's event is 1, the tickets' are 2 to 4.
    await expect(add(a.id, c.id)).resolves.toEqual({
      ok: true,
      value: { ticket: { ...a, revision: 2 }, blockerIds: [c.id], labels: [], eventSeq: 5 },
    });
    await expect(add(a.id, b.id)).resolves.toEqual({
      ok: true,
      value: { ticket: { ...a, revision: 3 }, blockerIds: [b.id, c.id], labels: [], eventSeq: 6 },
    });
    expect(eventTypes().slice(4)).toEqual(['ticket.blocker_added', 'ticket.blocker_added']);
    expect(projects.events.get(orgId)?.at(-1)?.traceId).toBe(traceId);
    expect(tracer.spans.map((span) => span.name)).toEqual(['app.addBlocker', 'app.addBlocker']);
  });

  it('changes nothing when the ticket already waits for the blocker, answering the latest seq', async () => {
    await add(a.id, b.id);
    await aTicketIn(orgId, projectId);
    await expect(add(a.id, b.id)).resolves.toEqual({
      ok: true,
      value: { ticket: { ...a, revision: 2 }, blockerIds: [b.id], labels: [], eventSeq: 6 },
    });
    expect(eventTypes()).toHaveLength(6);
  });

  it('refuses a blocker that would close a cycle with CycleDetected, recording nothing', async () => {
    await add(b.id, c.id);
    await add(c.id, a.id);
    await expect(add(a.id, b.id)).resolves.toMatchObject({
      ok: false,
      error: { code: 'CycleDetected', cycle: [a.id, b.id, c.id, a.id] },
    });
    expect(eventTypes()).toHaveLength(6);
    expect(tracer.spans.at(-1)?.attributes).toEqual({ 'crewboard.error.code': 'CycleDetected' });
  });

  it('refuses a ticket waiting for itself with SelfDependency', async () => {
    await expect(add(a.id, a.id)).resolves.toMatchObject({
      ok: false,
      error: { code: 'SelfDependency' },
    });
  });

  it.each([
    ['the ticket', () => [TicketId.generate(ids), a.id] as const, 0],
    ['the blocker', () => [a.id, TicketId.generate(ids)] as const, 1],
  ])(
    'refuses %s missing from the project with TicketNotFound, naming it',
    async (_case, pair, missing) => {
      const [ticketId, blockerId] = pair();
      await expect(add(ticketId, blockerId)).resolves.toEqual({
        ok: false,
        error: {
          code: 'TicketNotFound',
          message: `The project has no ticket ${[ticketId, blockerId][missing] ?? ''}.`,
        },
      });
      expect(eventTypes()).toHaveLength(4);
    },
  );

  it('refuses a blocker from another of the organization’s projects with TicketNotFound', async () => {
    const elsewhere = await aTicketIn(orgId, await aProjectIn(orgId));
    await expect(add(a.id, elsewhere.id)).resolves.toMatchObject({
      ok: false,
      error: { code: 'TicketNotFound' },
    });
  });

  it.each([
    ['a project the organization does not have', () => Promise.resolve(ProjectId.generate(ids))],
    ['another organization’s project', () => aProjectIn(OrgId.generate(ids))],
  ])('refuses %s with ProjectNotFound', async (_case, project) => {
    await expect(add(a.id, b.id, await project())).resolves.toMatchObject({
      ok: false,
      error: { code: 'ProjectNotFound' },
    });
  });

  it('fails, refusing to trust them, when the stored blockers already hold a cycle', async () => {
    const stored = tickets.blockers as Map<TicketId, Set<TicketId>>;
    stored.set(a.id, new Set([b.id]));
    stored.set(b.id, new Set([a.id]));
    await expect(add(a.id, c.id)).rejects.toThrow('The stored dependencies hold a cycle: ');
    expect(tracer.spans).toMatchObject([{ name: 'app.addBlocker', failed: true }]);
  });
});

describe('removeBlocker', () => {
  it('stops the ticket waiting for the blocker and records ticket.blocker_removed', async () => {
    await add(a.id, b.id);
    await add(a.id, c.id);
    await expect(remove(a.id, b.id)).resolves.toEqual({
      ok: true,
      value: { ticket: { ...a, revision: 4 }, blockerIds: [c.id], labels: [], eventSeq: 7 },
    });
    expect(eventTypes().at(-1)).toBe('ticket.blocker_removed');
    expect(tracer.spans.at(-1)?.name).toBe('app.removeBlocker');
  });

  it('changes nothing when the ticket does not wait for the blocker, answering the latest seq', async () => {
    await expect(remove(a.id, b.id)).resolves.toEqual({
      ok: true,
      value: { ticket: a, blockerIds: [], labels: [], eventSeq: 4 },
    });
    expect(eventTypes()).toHaveLength(4);
  });

  it('refuses a blocker missing from the project with TicketNotFound', async () => {
    await expect(remove(a.id, TicketId.generate(ids))).resolves.toMatchObject({
      ok: false,
      error: { code: 'TicketNotFound' },
    });
  });

  it('refuses another organization’s project with ProjectNotFound', async () => {
    await expect(remove(a.id, b.id, await aProjectIn(OrgId.generate(ids)))).resolves.toMatchObject({
      ok: false,
      error: { code: 'ProjectNotFound' },
    });
  });
});
