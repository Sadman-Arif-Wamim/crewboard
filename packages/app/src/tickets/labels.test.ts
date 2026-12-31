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
import { markTicketReady } from './drafts.ts';
import { addLabel, removeLabel } from './labels.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(59));
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const person = UserId.generate(ids);

let projects: InMemoryProjectStore;
let tickets: InMemoryTickets;
let tracer: RecordingTracer;
let orgId: OrgId;
let projectId: ProjectId;
let first: TicketId;
let second: TicketId;

async function aTicket(): Promise<TicketId> {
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
  return created.value.ticket.id;
}

beforeEach(async () => {
  projects = createInMemoryProjectStore();
  tickets = createInMemoryTickets(projects);
  tracer = createRecordingTracer();
  orgId = OrgId.generate(ids);
  const project = await createProject(
    { clock, ids, store: projects, tracer: createRecordingTracer() },
    { orgId, createdBy: person, name: 'Example', key: 'CREW', seed: undefined, traceId },
  );
  if (!project.ok) {
    throw new Error('Expected the project to be created.');
  }
  projectId = project.value.project.id;
  projects.readyRepositories.add(projectId);
  first = await aTicket();
  second = await aTicket();
});

const change = (use: typeof addLabel | typeof removeLabel, ticketId: TicketId, label: string) =>
  use(
    { clock, store: tickets.labelStoreIn(orgId), tracer },
    { projectId, ticketId, label, changedBy: person, traceId },
  );
const eventTypes = () => (projects.events.get(orgId) ?? []).map((event) => event.type).slice(3);

describe('addLabel and removeLabel', () => {
  it('put a label on and take it off, each with one event, leaving the revision', async () => {
    expect(await change(addLabel, first, 'bug')).toMatchObject({
      ok: true,
      value: { ticket: { revision: 1 }, labels: ['bug'], eventSeq: 4 },
    });
    expect(await change(removeLabel, first, 'bug')).toMatchObject({
      ok: true,
      value: { ticket: { revision: 1 }, labels: [], eventSeq: 5 },
    });
    expect(eventTypes()).toEqual(['ticket.edited', 'ticket.edited']);
    expect(tracer.spans.map((span) => span.name)).toEqual(['app.addLabel', 'app.removeLabel']);
  });

  it('use the project’s spelling of a label, whatever the case', async () => {
    await change(addLabel, first, 'API');
    expect(await change(addLabel, second, 'api')).toMatchObject({ value: { labels: ['API'] } });
    expect(await change(removeLabel, second, 'aPi')).toMatchObject({ value: { labels: [] } });
  });

  it('record nothing when nothing changes, answering the latest seq', async () => {
    await change(addLabel, first, 'bug');
    expect(await change(addLabel, first, 'Bug')).toMatchObject({
      ok: true,
      value: { eventSeq: 4 },
    });
    expect(await change(removeLabel, first, 'api')).toMatchObject({ value: { eventSeq: 4 } });
    expect(eventTypes()).toEqual(['ticket.edited']);
  });

  it('work in any status', async () => {
    await markTicketReady(
      { clock, ids, store: tickets.draftStoreIn(orgId), tracer },
      { projectId, ticketId: first, expectedRevision: 1, readiedBy: person, traceId },
    );
    expect(await change(addLabel, first, 'bug')).toMatchObject({
      ok: true,
      value: { ticket: { status: 'Ready' }, labels: ['bug'] },
    });
  });

  it('refuse an invalid label, one too many and a missing ticket', async () => {
    expect(await change(addLabel, first, ' ')).toMatchObject({ error: { code: 'InvalidLabel' } });
    for (let index = 0; index < maxLabelsPerTicket; index += 1) {
      await change(addLabel, first, `label ${String(index)}`);
    }
    expect(await change(addLabel, first, 'one more')).toMatchObject({
      error: { code: 'LabelLimitReached' },
    });
    expect(await change(addLabel, TicketId.generate(ids), 'bug')).toMatchObject({
      error: { code: 'TicketNotFound' },
    });
    projectId = ProjectId.generate(ids);
    expect(await change(removeLabel, first, 'bug')).toMatchObject({
      error: { code: 'ProjectNotFound' },
    });
  });
});
