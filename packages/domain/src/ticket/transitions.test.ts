import { ProjectId, TicketId, UserId, type Result } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
  type ManualClock,
} from '@crewboard/kernel/testing';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { aTicketIn } from '../test-builders.ts';
import type { TransitionName } from './errors.ts';
import {
  TicketStatus,
  type BlockedTicket,
  type DoneTicket,
  type DraftTicket,
  type InReviewTicket,
  type ReadyTicket,
  type Ticket,
} from './ticket.ts';
import {
  approve,
  block,
  createTicket,
  failQa,
  markReady,
  passQa,
  requestChanges,
  startWork,
  submitForQa,
  unblock,
  type TicketDecision,
  type TicketDeps,
} from './transitions.ts';

const startEpochMs = 1_800_000_000_000;

interface TestDeps extends TicketDeps {
  readonly clock: ManualClock;
}

function someDeps(seed = 1): TestDeps {
  const clock = createManualClock({ startEpochMs });
  return { clock, ids: createSeededIdGenerator(clock, createSeededRandom(seed)) };
}

/** Builds a ticket, then moves the clock on so the transition's timestamps differ from the ticket's. */
function aTicketThenLater(deps: TestDeps, status: TicketStatus): Ticket {
  const ticket = aTicketIn(deps, status);
  deps.clock.advanceMs(60_000);
  return ticket;
}

function expectOk<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error(`Expected a success, got ${JSON.stringify(result.error)}`);
  }
  return result.value;
}

function baseOf(ticket: Ticket) {
  return {
    id: ticket.id,
    projectId: ticket.projectId,
    title: ticket.title,
    createdAtEpochMs: ticket.createdAtEpochMs,
  };
}

const allStatuses = Object.values(TicketStatus);

interface TransitionCase {
  readonly name: TransitionName;
  readonly allowedFrom: readonly TicketStatus[];
  readonly to: TicketStatus;
  readonly run: (
    deps: TestDeps,
    ticket: Ticket,
  ) => Result<TicketDecision, { readonly code: string }>;
}

const transitions: readonly TransitionCase[] = [
  { name: 'markReady', allowedFrom: ['Draft'], to: 'Ready', run: markReady },
  {
    name: 'startWork',
    allowedFrom: ['Ready'],
    to: 'InProgress',
    run: (deps, ticket) => startWork(deps, ticket, { unfinishedBlockerIds: [] }),
  },
  { name: 'submitForQa', allowedFrom: ['InProgress'], to: 'InQa', run: submitForQa },
  { name: 'passQa', allowedFrom: ['InQa'], to: 'InReview', run: passQa },
  { name: 'failQa', allowedFrom: ['InQa'], to: 'InProgress', run: failQa },
  {
    name: 'approve',
    allowedFrom: ['InReview'],
    to: 'Done',
    run: (deps, ticket) => approve(deps, ticket, { reviewerId: UserId.generate(deps.ids) }),
  },
  { name: 'requestChanges', allowedFrom: ['InReview'], to: 'InProgress', run: requestChanges },
  {
    name: 'block',
    allowedFrom: ['Ready', 'InProgress', 'InQa', 'InReview'],
    to: 'Blocked',
    run: (deps, ticket) => block(deps, ticket, { reason: 'Waiting for credentials' }),
  },
  { name: 'unblock', allowedFrom: ['Blocked'], to: 'Ready', run: unblock },
];

const allowedCases = transitions.flatMap((transition) =>
  transition.allowedFrom.map((from) => ({ ...transition, from })),
);
const rejectedCases = transitions.flatMap((transition) =>
  allStatuses
    .filter((from) => !transition.allowedFrom.includes(from))
    .map((from) => ({ ...transition, from })),
);

describe('ticket transitions', () => {
  it('covers every transition from every state', () => {
    expect(allowedCases.length + rejectedCases.length).toBe(
      transitions.length * allStatuses.length,
    );
  });

  describe.each(allowedCases)('$name from $from', ({ from, to, run }) => {
    it(`moves the ticket to ${to} and records one event`, () => {
      const deps = someDeps();
      const decision = expectOk(run(deps, aTicketThenLater(deps, from)));
      expect(decision.ticket.status).toBe(to);
      expect(decision.events).toHaveLength(1);
      expect(decision.events[0]?.occurredAtEpochMs).toBe(deps.clock.nowEpochMs());
    });

    it('leaves the ticket it was given unchanged', () => {
      const deps = someDeps();
      const ticket = Object.freeze(aTicketThenLater(deps, from));
      const copy = { ...ticket };
      run(deps, ticket);
      expect(ticket).toStrictEqual(copy);
    });
  });

  describe.each(rejectedCases)('$name from $from', ({ name, from, run }) => {
    it('rejects the transition with InvalidTransition', () => {
      const deps = someDeps();
      const ticket = aTicketThenLater(deps, from);
      expect(run(deps, ticket)).toStrictEqual({
        ok: false,
        error: {
          code: 'InvalidTransition',
          message: `Cannot ${name} a ticket that is ${from}.`,
          ticketId: ticket.id,
          from,
          transition: name,
        },
      });
    });
  });

  describe('createTicket', () => {
    it('creates a draft with a new ID and records TicketCreated', () => {
      const deps = someDeps();
      const projectId = ProjectId.generate(deps.ids);
      const decision = expectOk(createTicket(deps, { projectId, title: 'Add a health endpoint' }));
      const { id } = decision.ticket;
      expect(TicketId.parse(id).ok).toBe(true);
      expect(decision).toStrictEqual({
        ticket: {
          status: 'Draft',
          id,
          projectId,
          title: 'Add a health endpoint',
          createdAtEpochMs: startEpochMs,
        },
        events: [
          {
            type: 'TicketCreated',
            version: 1,
            occurredAtEpochMs: startEpochMs,
            payload: { ticketId: id, projectId },
          },
        ],
      });
    });

    it('trims the title', () => {
      const deps = someDeps();
      const projectId = ProjectId.generate(deps.ids);
      const decision = expectOk(
        createTicket(deps, { projectId, title: '  Add a health endpoint ' }),
      );
      expect(decision.ticket.title).toBe('Add a health endpoint');
    });

    it.each(['', '   ', '\n\t'])('rejects the blank title %j with TitleRequired', (title) => {
      const deps = someDeps();
      const projectId = ProjectId.generate(deps.ids);
      expect(createTicket(deps, { projectId, title })).toStrictEqual({
        ok: false,
        error: { code: 'TitleRequired', message: 'A ticket needs a title.' },
      });
    });

    it('gives each ticket a different ID', () => {
      const deps = someDeps();
      const projectId = ProjectId.generate(deps.ids);
      const first = expectOk(createTicket(deps, { projectId, title: 'One' }));
      const second = expectOk(createTicket(deps, { projectId, title: 'Two' }));
      expect(first.ticket.id).not.toBe(second.ticket.id);
    });

    it('makes the same decision from the same seed', () => {
      const decide = (): unknown => {
        const deps = someDeps(42);
        return createTicket(deps, { projectId: ProjectId.generate(deps.ids), title: 'Same' });
      };
      expect(decide()).toStrictEqual(decide());
    });
  });

  describe('markReady', () => {
    it('moves a draft to Ready and records TicketMarkedReady', () => {
      const deps = someDeps();
      const ticket = aTicketThenLater(deps, 'Draft');
      const now = deps.clock.nowEpochMs();
      expect(expectOk(markReady(deps, ticket))).toStrictEqual({
        ticket: { ...baseOf(ticket), status: 'Ready', readyAtEpochMs: now },
        events: [
          {
            type: 'TicketMarkedReady',
            version: 1,
            occurredAtEpochMs: now,
            payload: { ticketId: ticket.id },
          },
        ],
      });
    });
  });

  describe('startWork', () => {
    it('starts a new run and records TicketStarted', () => {
      const deps = someDeps();
      const ticket = aTicketThenLater(deps, 'Ready');
      const now = deps.clock.nowEpochMs();
      const decision = expectOk(startWork(deps, ticket, { unfinishedBlockerIds: [] }));
      const { runId } = decision.ticket;
      expect(decision).toStrictEqual({
        ticket: { ...baseOf(ticket), status: 'InProgress', runId, startedAtEpochMs: now },
        events: [
          {
            type: 'TicketStarted',
            version: 1,
            occurredAtEpochMs: now,
            payload: { ticketId: ticket.id, runId },
          },
        ],
      });
    });

    it('rejects a ready ticket with unfinished blockers with BlockersNotDone', () => {
      const deps = someDeps();
      const ticket = aTicketThenLater(deps, 'Ready');
      const blockerIds = [TicketId.generate(deps.ids), TicketId.generate(deps.ids)];
      expect(startWork(deps, ticket, { unfinishedBlockerIds: blockerIds })).toStrictEqual({
        ok: false,
        error: {
          code: 'BlockersNotDone',
          message: `Ticket ${ticket.id} has 2 blocker(s) that are not done.`,
          ticketId: ticket.id,
          blockerIds,
        },
      });
    });

    it('reports a wrong state before unfinished blockers', () => {
      const deps = someDeps();
      const ticket = aTicketThenLater(deps, 'Draft');
      const result = startWork(deps, ticket, {
        unfinishedBlockerIds: [TicketId.generate(deps.ids)],
      });
      expect(result.ok ? undefined : result.error.code).toBe('InvalidTransition');
    });
  });

  describe('submitForQa', () => {
    it('starts a QA run with its own ID and records TicketSubmittedForQa', () => {
      const deps = someDeps();
      const ticket = aTicketThenLater(deps, 'InProgress');
      const now = deps.clock.nowEpochMs();
      const decision = expectOk(submitForQa(deps, ticket));
      const { runId } = decision.ticket;
      expect(ticket.status === 'InProgress' && ticket.runId).not.toBe(runId);
      expect(decision).toStrictEqual({
        ticket: { ...baseOf(ticket), status: 'InQa', runId, qaStartedAtEpochMs: now },
        events: [
          {
            type: 'TicketSubmittedForQa',
            version: 1,
            occurredAtEpochMs: now,
            payload: { ticketId: ticket.id, runId },
          },
        ],
      });
    });
  });

  describe('passQa', () => {
    it('sends the ticket to review without a run and records TicketPassedQa', () => {
      const deps = someDeps();
      const ticket = aTicketThenLater(deps, 'InQa');
      const now = deps.clock.nowEpochMs();
      expect(expectOk(passQa(deps, ticket))).toStrictEqual({
        ticket: { ...baseOf(ticket), status: 'InReview', reviewRequestedAtEpochMs: now },
        events: [
          {
            type: 'TicketPassedQa',
            version: 1,
            occurredAtEpochMs: now,
            payload: { ticketId: ticket.id },
          },
        ],
      });
    });
  });

  describe('failQa', () => {
    it('sends the ticket back to a new build run and records TicketFailedQa', () => {
      const deps = someDeps();
      const ticket = aTicketThenLater(deps, 'InQa');
      const now = deps.clock.nowEpochMs();
      const decision = expectOk(failQa(deps, ticket));
      const { runId } = decision.ticket;
      expect(ticket.status === 'InQa' && ticket.runId).not.toBe(runId);
      expect(decision).toStrictEqual({
        ticket: { ...baseOf(ticket), status: 'InProgress', runId, startedAtEpochMs: now },
        events: [
          {
            type: 'TicketFailedQa',
            version: 1,
            occurredAtEpochMs: now,
            payload: { ticketId: ticket.id, runId },
          },
        ],
      });
    });
  });

  describe('approve', () => {
    it('finishes the ticket, keeps the reviewer and records TicketApproved', () => {
      const deps = someDeps();
      const ticket = aTicketThenLater(deps, 'InReview');
      const reviewerId = UserId.generate(deps.ids);
      const now = deps.clock.nowEpochMs();
      expect(expectOk(approve(deps, ticket, { reviewerId }))).toStrictEqual({
        ticket: { ...baseOf(ticket), status: 'Done', approvedBy: reviewerId, doneAtEpochMs: now },
        events: [
          {
            type: 'TicketApproved',
            version: 1,
            occurredAtEpochMs: now,
            payload: { ticketId: ticket.id, reviewerId },
          },
        ],
      });
    });
  });

  describe('requestChanges', () => {
    it('sends the ticket back to a new build run and records TicketChangesRequested', () => {
      const deps = someDeps();
      const ticket = aTicketThenLater(deps, 'InReview');
      const now = deps.clock.nowEpochMs();
      const decision = expectOk(requestChanges(deps, ticket));
      const { runId } = decision.ticket;
      expect(decision).toStrictEqual({
        ticket: { ...baseOf(ticket), status: 'InProgress', runId, startedAtEpochMs: now },
        events: [
          {
            type: 'TicketChangesRequested',
            version: 1,
            occurredAtEpochMs: now,
            payload: { ticketId: ticket.id, runId },
          },
        ],
      });
    });
  });

  describe('block', () => {
    it.each(['Ready', 'InProgress', 'InQa', 'InReview'] as const)(
      'blocks a ticket that is %s, trims the reason and records where it came from',
      (from) => {
        const deps = someDeps();
        const ticket = aTicketThenLater(deps, from);
        const now = deps.clock.nowEpochMs();
        expect(
          expectOk(block(deps, ticket, { reason: ' Waiting for credentials  ' })),
        ).toStrictEqual({
          ticket: {
            ...baseOf(ticket),
            status: 'Blocked',
            reason: 'Waiting for credentials',
            blockedAtEpochMs: now,
          },
          events: [
            {
              type: 'TicketBlocked',
              version: 1,
              occurredAtEpochMs: now,
              payload: { ticketId: ticket.id, from },
            },
          ],
        });
      },
    );

    it.each(['', '  '])('rejects the blank reason %j with BlockReasonRequired', (reason) => {
      const deps = someDeps();
      const ticket = aTicketThenLater(deps, 'InProgress');
      expect(block(deps, ticket, { reason })).toStrictEqual({
        ok: false,
        error: {
          code: 'BlockReasonRequired',
          message: 'Blocking a ticket needs a reason.',
          ticketId: ticket.id,
        },
      });
    });

    it('reports a wrong state before a blank reason', () => {
      const deps = someDeps();
      const result = block(deps, aTicketThenLater(deps, 'Done'), { reason: '' });
      expect(result.ok ? undefined : result.error.code).toBe('InvalidTransition');
    });
  });

  describe('unblock', () => {
    it('returns the ticket to Ready and records TicketUnblocked', () => {
      const deps = someDeps();
      const ticket = aTicketThenLater(deps, 'Blocked');
      const now = deps.clock.nowEpochMs();
      expect(expectOk(unblock(deps, ticket))).toStrictEqual({
        ticket: { ...baseOf(ticket), status: 'Ready', readyAtEpochMs: now },
        events: [
          {
            type: 'TicketUnblocked',
            version: 1,
            occurredAtEpochMs: now,
            payload: { ticketId: ticket.id },
          },
        ],
      });
    });
  });

  describe('state types', () => {
    it('carries only the data valid in each state', () => {
      expectTypeOf<DraftTicket>().not.toHaveProperty('runId');
      expectTypeOf<ReadyTicket>().not.toHaveProperty('runId');
      expectTypeOf<InReviewTicket>().not.toHaveProperty('runId');
      expectTypeOf<DoneTicket>().toHaveProperty('approvedBy').toEqualTypeOf<UserId>();
      expectTypeOf<DraftTicket>().not.toHaveProperty('approvedBy');
      expectTypeOf<BlockedTicket>().toHaveProperty('reason').toEqualTypeOf<string>();
      expectTypeOf<ReadyTicket>().not.toHaveProperty('reason');
    });
  });
});
