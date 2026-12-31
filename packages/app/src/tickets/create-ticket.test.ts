import { maxLabelsPerTicket } from '@crewboard/domain';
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
import { createTicket } from './create-ticket.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(44));
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

let projects: InMemoryProjectStore;
let tickets: InMemoryTickets;
let tracer: RecordingTracer;
let orgId: OrgId;
let createdBy: UserId;
let projectId: ProjectId;

async function aProjectIn(org: OrgId): Promise<ProjectId> {
  const created = await createProject(
    { clock, ids, store: projects, tracer: createRecordingTracer() },
    { orgId: org, createdBy, name: 'Example Project', key: 'CREW', seed: undefined, traceId },
  );
  if (!created.ok) {
    throw new Error('Expected the project to be created.');
  }
  return created.value.project.id;
}

beforeEach(async () => {
  projects = createInMemoryProjectStore();
  tracer = createRecordingTracer();
  orgId = OrgId.generate(ids);
  createdBy = UserId.generate(ids);
  tickets = createInMemoryTickets(projects);
  projectId = await aProjectIn(orgId);
});

function create(input: Partial<Parameters<typeof createTicket>[1]> = {}) {
  return createTicket(
    { clock, ids, store: tickets.storeIn(orgId), tracer },
    {
      projectId: input.projectId ?? projectId,
      createdBy,
      title: input.title ?? 'Add a health endpoint',
      description: input.description ?? 'Answer GET /healthz with 200 while the server runs.',
      lane: input.lane ?? 'backend',
      acceptanceCriteria: input.acceptanceCriteria ?? [],
      blockerIds: input.blockerIds ?? [],
      labels: input.labels ?? [],
      traceId,
    },
  );
}

describe('createTicket', () => {
  it('stores a draft with its title, description and lane, and returns its key and event seq', async () => {
    const created = await create({ title: ' Add a health endpoint ', lane: 'infra' });
    const ticket = {
      status: 'Draft',
      id: created.ok ? created.value.ticket.id : undefined,
      key: 'CREW-1',
      projectId,
      title: 'Add a health endpoint',
      description: 'Answer GET /healthz with 200 while the server runs.',
      lane: 'infra',
      acceptanceCriteria: [],
      revision: 1,
      createdAtEpochMs: clock.nowEpochMs(),
    };
    expect(created).toEqual({
      ok: true,
      value: { ticket, blockerIds: [], labels: [], eventSeq: 2 },
    });
    expect(tickets.tickets).toEqual([ticket]);
    expect(projects.events.get(orgId)?.at(-1)).toEqual({ type: 'TicketCreated', seq: 2, traceId });
  });

  it('stores its criteria, labels and blockers, answering the seq of the last event', async () => {
    const blocker = await create();
    const blockerId = blocker.ok ? blocker.value.ticket.id : TicketId.generate(ids);
    const created = await create({
      acceptanceCriteria: ['  GET /healthz answers 200  '],
      blockerIds: [blockerId, blockerId],
      labels: ['bug', 'API', 'Bug'],
    });
    expect(created).toMatchObject({
      ok: true,
      value: {
        ticket: { acceptanceCriteria: ['GET /healthz answers 200'], revision: 1 },
        blockerIds: [blockerId],
        labels: ['API', 'bug'],
        eventSeq: 4,
      },
    });
    expect(projects.events.get(orgId)?.map((event) => event.type)).toEqual([
      ...['ProjectCreated', 'TicketCreated', 'TicketCreated', 'ticket.blocker_added'],
    ]);
  });

  it.each([
    ['a criterion of two lines', { acceptanceCriteria: ['one\ntwo'] }, 'InvalidAcceptanceCriteria'],
    ['a label that is empty', { labels: [' '] }, 'InvalidLabel'],
    [
      'more labels than a ticket may have',
      { labels: Array.from({ length: maxLabelsPerTicket + 1 }, (_, n) => `label ${String(n)}`) },
      'LabelLimitReached',
    ],
    ['a blocker the project lacks', { blockerIds: [TicketId.generate(ids)] }, 'TicketNotFound'],
  ])('refuses %s and stores nothing', async (_case, input, code) => {
    expect(await create(input)).toMatchObject({ ok: false, error: { code } });
    expect(tickets.tickets).toEqual([]);
    expect(projects.events.get(orgId)).toHaveLength(1);
  });

  it('runs in the app.createTicket span', async () => {
    await create();
    expect(tracer.spans).toEqual([
      { name: 'app.createTicket', attributes: {}, exception: undefined, failed: false },
    ]);
  });

  it.each([
    ['a blank title', { title: '  ' }, 'InvalidName'],
    [
      'a description with a NUL character',
      { description: 'nul\u0000here' },
      'InvalidTicketDescription',
    ],
    ['the QA lane, which is a pipeline stage', { lane: 'qa' }, 'UnknownLane'],
  ])('refuses %s, stores nothing and records the code on the span', async (_case, input, code) => {
    expect(await create(input)).toMatchObject({ ok: false, error: { code } });
    expect(tickets.tickets).toEqual([]);
    expect(projects.events.get(orgId)).toHaveLength(1);
    expect(tracer.spans).toEqual([
      {
        name: 'app.createTicket',
        attributes: { 'crewboard.error.code': code },
        exception: undefined,
        failed: false,
      },
    ]);
  });

  it('refuses a project the organization does not have with ProjectNotFound', async () => {
    expect(await create({ projectId: ProjectId.generate(ids) })).toMatchObject({
      ok: false,
      error: { code: 'ProjectNotFound' },
    });
    expect(tickets.tickets).toEqual([]);
  });

  it('refuses another organization’s project with ProjectNotFound', async () => {
    const othersProject = await aProjectIn(OrgId.generate(ids));
    expect(await create({ projectId: othersProject })).toMatchObject({
      ok: false,
      error: { code: 'ProjectNotFound' },
    });
    expect(tickets.tickets).toEqual([]);
  });

  it('marks the span as failed when the store throws, and rethrows', async () => {
    const failure = new Error('connection lost');
    const failing = createTicket(
      {
        clock,
        ids,
        store: { ...tickets.storeIn(orgId), create: () => Promise.reject(failure) },
        tracer,
      },
      {
        projectId,
        createdBy,
        title: 'Add a health endpoint',
        description: '',
        lane: 'backend',
        traceId,
      },
    );
    await expect(failing).rejects.toBe(failure);
    expect(tracer.spans.at(-1)).toMatchObject({ name: 'app.createTicket', failed: true });
  });
});
