import { exampleTicketKey } from '@crewboard/app/testing';
import {
  approve,
  block,
  createTicket,
  markReady,
  parseEngineName,
  parseLabelName,
  passQa,
  startWork,
  submitForQa,
  TicketStatus,
  type NewDraftTicket,
  type Ticket,
  type TicketDecision,
} from '@crewboard/domain';
import { ProjectId, TicketId, UserId, type Result } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { apiTicketStatus, ticketBody, ticketSchema, type TicketLinks } from './ticket-body.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(45));
const deps = { clock, ids };

function unwrap<T extends Ticket | NewDraftTicket>(result: Result<TicketDecision<T>, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected the transition to succeed: ${JSON.stringify(result.error)}`);
  }
  clock.advanceMs(1_000);
  return result.value.ticket;
}

/** A ticket in every state, each reached through the real transitions. */
function ticketsInEveryState(): Record<TicketStatus, Ticket> {
  const created = unwrap(
    createTicket(deps, {
      projectId: ProjectId.generate(ids),
      createdBy: UserId.generate(ids),
      title: 'Add a health endpoint',
      description: 'Answer GET /healthz with 200.',
      lane: 'backend',
      acceptanceCriteria: ['GET /healthz answers 200.'],
    }),
  );
  const draft = { ...created, key: exampleTicketKey() };
  const ready = unwrap(markReady(deps, draft));
  const inProgress = unwrap(startWork(deps, ready, { unfinishedBlockerIds: [] }));
  const inQa = unwrap(submitForQa(deps, inProgress));
  const inReview = unwrap(passQa(deps, inQa));
  return {
    Draft: draft,
    Ready: ready,
    InProgress: inProgress,
    InQa: inQa,
    InReview: inReview,
    Done: unwrap(approve(deps, inReview, { reviewerId: UserId.generate(ids) })),
    Blocked: unwrap(block(deps, ready, { reason: 'Waiting for the design review' })),
  };
}

const sharedFields = [
  'acceptance_criteria',
  'blocker_ids',
  'created_at',
  'description',
  'id',
  'key',
  'labels',
  'lane',
  'project_id',
  'revision',
  'status',
  'title',
];

/** The fields each state adds to the shared ones. */
const stateFields: Record<TicketStatus, readonly string[]> = {
  Draft: [],
  Ready: ['ready_at'],
  InProgress: ['run_id', 'started_at', 'waiting'],
  InQa: ['qa_started_at', 'run_id', 'waiting'],
  InReview: ['review_requested_at'],
  Done: ['approved_by', 'done_at'],
  Blocked: ['blocked_at', 'reason'],
};

function aLabel(name: string) {
  const label = parseLabelName(name);
  if (!label.ok) {
    throw new Error(label.error.message);
  }
  return label.value;
}

const noLinks: TicketLinks = { blockerIds: [], labels: [] };

describe('ticketBody', () => {
  const tickets = ticketsInEveryState();

  it.each(Object.values(TicketStatus))(
    'gives a %s ticket its snake-case status and only the fields of that state',
    (status) => {
      const body = ticketBody(tickets[status], noLinks);
      expect(body.status).toBe(apiTicketStatus[status]);
      expect(Object.keys(body).sort()).toEqual([...sharedFields, ...stateFields[status]].sort());
      expect(ticketSchema.parse(body)).toStrictEqual(body);
    },
  );

  it('writes a draft and its links exactly, keeping the order given', () => {
    const draft = tickets.Draft;
    const blockerIds = [TicketId.generate(ids), TicketId.generate(ids)];
    const labels = ['API', 'bug'].map(aLabel);
    expect(ticketBody(draft, { blockerIds, labels })).toStrictEqual({
      status: 'draft',
      id: draft.id,
      key: 'EXAMPLE-1',
      project_id: draft.projectId,
      title: 'Add a health endpoint',
      description: 'Answer GET /healthz with 200.',
      lane: 'backend',
      acceptance_criteria: ['GET /healthz answers 200.'],
      labels: ['API', 'bug'],
      revision: 1,
      created_at: '2027-01-15T08:00:00.000Z',
      blocker_ids: blockerIds,
    });
  });

  it('writes the run, reviewer, reason and times of the states that have them', () => {
    const { InProgress, InQa, Done, Blocked } = tickets;
    expect(ticketBody(InProgress, noLinks)).toMatchObject({
      run_id: InProgress.status === 'InProgress' ? InProgress.runId : undefined,
      started_at: '2027-01-15T08:00:02.000Z',
    });
    expect(ticketBody(InQa, noLinks)).toMatchObject({
      run_id: InQa.status === 'InQa' ? InQa.runId : undefined,
      qa_started_at: '2027-01-15T08:00:03.000Z',
    });
    expect(ticketBody(Done, noLinks)).toMatchObject({
      approved_by: Done.status === 'Done' ? Done.approvedBy : undefined,
      done_at: '2027-01-15T08:00:05.000Z',
    });
    expect(ticketBody(Blocked, noLinks)).toMatchObject({
      reason: 'Waiting for the design review',
      blocked_at: '2027-01-15T08:00:06.000Z',
    });
  });

  it('says what the run of a ticket in work waits for, and nothing for any other ticket', () => {
    const altSim = parseEngineName('alt-sim');
    if (!altSim.ok) {
      throw new Error(altSim.error.message);
    }
    expect(ticketBody(tickets.InProgress, noLinks)).toMatchObject({ waiting: null });
    expect(ticketBody(tickets.InProgress, noLinks, null)).toMatchObject({
      waiting: { engines: null },
    });
    expect(ticketBody(tickets.InQa, noLinks, [altSim.value])).toMatchObject({
      waiting: { engines: ['alt-sim'] },
    });
    expect(ticketBody(tickets.Blocked, noLinks, null)).not.toHaveProperty('waiting');
  });

  it('never sends a field of another state, because the schema drops it', () => {
    const body = { ...ticketBody(tickets.Draft, noLinks), run_id: 'example-run' };
    expect(ticketSchema.parse(body)).not.toHaveProperty('run_id');
  });
});

describe('the Ticket component', () => {
  it('is the schema of every ticket in the OpenAPI document, emitted once', async () => {
    const { buildOpenApiDocument } = await import('../openapi-document.ts');
    // Safe: @fastify/swagger always returns an OpenAPI document with paths and components.
    const document = (await buildOpenApiDocument()) as {
      paths: Record<string, Record<string, unknown>>;
      components: { schemas: Record<string, unknown> };
    };
    const ticketRefs = JSON.stringify(document.paths).split('"#/components/schemas/Ticket"');
    expect(ticketRefs).toHaveLength(10);
    expect(document.components.schemas['Ticket']).toMatchObject({
      oneOf: expect.any(Array) as unknown,
    });
  });

  it('lists the states in the domain’s order, which clients show them in', async () => {
    const { buildOpenApiDocument } = await import('../openapi-document.ts');
    // Safe: the Ticket component is a oneOf of objects whose status is a single-value enum.
    const document = (await buildOpenApiDocument()) as {
      components: {
        schemas: { Ticket: { oneOf: { properties: { status: { enum: [string] } } }[] } };
      };
    };
    const states = document.components.schemas.Ticket.oneOf;
    expect(states.map((state) => state.properties.status.enum[0])).toEqual(
      Object.values(TicketStatus).map((status) => apiTicketStatus[status]),
    );
  });
});
