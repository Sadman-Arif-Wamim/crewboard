import { createTicket, markReady, TicketStatus, type Ticket } from '@crewboard/domain';
import { ProjectId, UserId, type Result, type TicketId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { createRecordingTracer } from '../testing.ts';
import { exampleTicketKey } from '../tickets/test-support.ts';
import { startableTickets, type ReadinessChange, type ReadinessReader } from './ready-tickets.ts';

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a value, got ${JSON.stringify(result.error)}.`);
  }
  return result.value;
}

function aProject() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const deps = { clock, ids: createSeededIdGenerator(clock, createSeededRandom(34)) };
  const tracer = createRecordingTracer();
  const tickets = new Map<TicketId, Ticket>();
  const blockerIds = new Map<TicketId, readonly TicketId[]>();
  /** The project's tickets, as the database reads them. */
  const reader: ReadinessReader = {
    readinessAfter: (projectId, change) => {
      const inProject = [...tickets.values()].filter((ticket) => ticket.projectId === projectId);
      const candidateIds =
        change.kind === 'ticket'
          ? [change.ticketId]
          : inProject
              .map((ticket) => ticket.id)
              .filter((id) => blockerIds.get(id)?.includes(change.ticketId));
      return Promise.resolve({
        candidateIds,
        edges: new Map(candidateIds.map((id) => [id, new Set(blockerIds.get(id))])),
        statuses: new Map(inProject.map((ticket) => [ticket.id, ticket.status])),
      });
    },
  };
  const projectId = ProjectId.generate(deps.ids);
  const userId = UserId.generate(deps.ids);
  /** A ticket that waits for `blockers`. */
  const add = (status: 'Draft' | 'Ready' | 'Done', ...blockers: readonly TicketId[]): TicketId => {
    const { ticket: created } = parsed(
      createTicket(deps, {
        ...{ projectId, createdBy: userId, title: 'Example', description: '', lane: 'backend' },
      }),
    );
    const draft = { ...created, key: exampleTicketKey(tickets.size + 1) };
    const ready = parsed(markReady(deps, draft)).ticket;
    const done: Ticket = {
      ...ready,
      status: TicketStatus.Done,
      approvedBy: userId,
      doneAtEpochMs: 0,
    };
    tickets.set(draft.id, { Draft: draft, Ready: ready, Done: done }[status]);
    blockerIds.set(draft.id, blockers);
    return draft.id;
  };
  const startable = (kind: ReadinessChange['kind'], ticketId: TicketId) =>
    startableTickets({ reader, tracer }, { projectId, change: { kind, ticketId } });
  return { blockerIds, tracer, add, startable };
}

describe('startableTickets', () => {
  it('answers a ready ticket whose blockers are all done, and no other ready ticket', async () => {
    const project = aProject();
    project.add('Ready');
    const ticket = project.add('Ready', project.add('Done'), project.add('Done'));
    expect(await project.startable('ticket', ticket)).toEqual([ticket]);
    expect(project.tracer.spans.map((span) => span.name)).toEqual(['app.startableTickets']);
  });

  it('answers nothing for a draft, a finished ticket, or one still waiting', async () => {
    const project = aProject();
    const waiting = project.add('Ready', project.add('Done'), project.add('Ready'));
    for (const ticket of [project.add('Draft'), project.add('Done'), waiting]) {
      expect(await project.startable('ticket', ticket)).toEqual([]);
    }
  });

  it('answers the dependents of a finished ticket that wait for nothing else', async () => {
    const project = aProject();
    const done = project.add('Done');
    const [first, second] = [project.add('Ready', done), project.add('Ready', done)];
    project.add('Ready', done, project.add('Ready'));
    project.add('Draft', done);
    expect(await project.startable('dependents', done)).toEqual([first, second]);
  });

  it('throws on a stored cycle, which only a fault can make', async () => {
    const project = aProject();
    const one = project.add('Ready');
    project.blockerIds.set(one, [one]);
    await expect(project.startable('ticket', one)).rejects.toThrow(/hold a cycle/);
  });
});
