import { ProjectId, TicketId, UserId, type Result } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
  type ManualClock,
} from '@crewboard/kernel/testing';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { aTicketIn, aTicketKey } from '../test-builders.ts';
import type { TransitionName } from './errors.ts';
import {
  TicketStatus,
  ticketStatusChanges,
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
  markNewReady,
  markReady,
  passQa,
  requestChanges,
  returnForConflict,
  resumeWork,
  startWork,
  submitForQa,
  submitForReview,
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
    key: ticket.key,
    projectId: ticket.projectId,
    title: ticket.title,
    description: ticket.description,
    lane: ticket.lane,
    acceptanceCriteria: ticket.acceptanceCriteria,
    revision: ticket.revision,
    createdAtEpochMs: ticket.createdAtEpochMs,
  };
}

/** What a person types to create a ticket, with any field replaced. */
function aNewTicket(
  deps: TestDeps,
  fields: Partial<Parameters<typeof createTicket>[1]> = {},
): Parameters<typeof createTicket>[1] {
  return {
    projectId: ProjectId.generate(deps.ids),
    createdBy: UserId.generate(deps.ids),
    title: 'Add a health endpoint',
    description: 'Answer GET /healthz with 200 while the server runs.',
    lane: 'backend',
    ...fields,
  };
}

const allStatuses = Object.values(TicketStatus);

describe('markNewReady', () => {
  it('readies a draft that has no key yet, with the event of marking one ready', () => {
    const deps = someDeps();
    const { ticket: draft } = expectOk(createTicket(deps, aNewTicket(deps)));
    deps.clock.advanceMs(60_000);
    const { ticket, events } = markNewReady(deps, draft);
    const readyAtEpochMs = startEpochMs + 60_000;
    expect(ticket).toEqual({ ...draft, status: 'Ready', readyAtEpochMs });
    expect(ticket).not.toHaveProperty('key');
    const stored = expectOk(markReady(deps, { ...draft, key: aTicketKey() }));
    expect(events).toEqual(stored.events);
  });
});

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
  { name: 'submitForReview', allowedFrom: ['InProgress'], to: 'InReview', run: submitForReview },
  { name: 'resumeWork', allowedFrom: ['InQa', 'InReview'], to: 'InProgress', run: resumeWork },
  {
    name: 'approve',
    allowedFrom: ['InReview'],
    to: 'Done',
    run: (deps, ticket) => approve(deps, ticket, { reviewerId: UserId.generate(deps.ids) }),
  },
  { name: 'requestChanges', allowedFrom: ['InReview'], to: 'InProgress', run: requestChanges },
  {
    name: 'returnForConflict',
    allowedFrom: ['InReview'],
    to: 'InProgress',
    run: returnForConflict,
  },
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

  it('make exactly the status changes ticketStatusChanges lists', () => {
    const made = (from: TicketStatus) =>
      new Set(allowedCases.filter((each) => each.from === from).map((each) => each.to));
    for (const from of allStatuses) {
      expect(new Set(ticketStatusChanges[from]), from).toEqual(made(from));
    }
  });

  describe.each(allowedCases)('$name from $from', ({ from, to, run }) => {
    it(`moves the ticket to ${to} and records it`, () => {
      const deps = someDeps();
      const decision = expectOk(run(deps, aTicketThenLater(deps, from)));
      expect(decision.ticket.status).toBe(to);
      // Only the last transition records two events: the approval, then that the ticket is done.
      expect(decision.events).toHaveLength(to === 'Done' ? 2 : 1);
      for (const event of decision.events) {
        expect(event.occurredAtEpochMs).toBe(deps.clock.nowEpochMs());
      }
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
    it('creates a draft with a new ID and records TicketCreated with its author', () => {
      const deps = someDeps();
      const input = aNewTicket(deps);
      const decision = expectOk(createTicket(deps, input));
      const { id } = decision.ticket;
      expect(TicketId.parse(id).ok).toBe(true);
      expect(decision).toStrictEqual({
        ticket: {
          status: 'Draft',
          id,
          projectId: input.projectId,
          title: 'Add a health endpoint',
          description: 'Answer GET /healthz with 200 while the server runs.',
          lane: 'backend',
          acceptanceCriteria: [],
          revision: 1,
          createdAtEpochMs: startEpochMs,
        },
        events: [
          {
            type: 'TicketCreated',
            version: 1,
            occurredAtEpochMs: startEpochMs,
            payload: { ticketId: id, projectId: input.projectId, createdBy: input.createdBy },
          },
        ],
      });
    });

    it('trims the title and the description', () => {
      const deps = someDeps();
      const decision = expectOk(
        createTicket(
          deps,
          aNewTicket(deps, { title: '  Add a health endpoint ', description: '\n Line one\n' }),
        ),
      );
      expect(decision.ticket.title).toBe('Add a health endpoint');
      expect(decision.ticket.description).toBe('Line one');
    });

    it('accepts an empty description', () => {
      const deps = someDeps();
      const decision = expectOk(createTicket(deps, aNewTicket(deps, { description: '' })));
      expect(decision.ticket.description).toBe('');
    });

    it.each(['', '   ', 'two\nlines'])('rejects the title %j with InvalidName', (title) => {
      const deps = someDeps();
      expect(createTicket(deps, aNewTicket(deps, { title }))).toStrictEqual({
        ok: false,
        error: {
          code: 'InvalidName',
          message: 'The ticket title must be 1 to 200 characters, without control characters.',
          field: 'ticketTitle',
        },
      });
    });

    it('rejects a description with a NUL character with InvalidTicketDescription', () => {
      const deps = someDeps();
      const result = createTicket(deps, aNewTicket(deps, { description: 'nul\u0000here' }));
      expect(result.ok ? undefined : result.error.code).toBe('InvalidTicketDescription');
    });

    it('keeps acceptance criteria, and rejects hidden characters in one', () => {
      const deps = someDeps();
      const create = (criterion: string) =>
        createTicket(deps, aNewTicket(deps, { acceptanceCriteria: [criterion] }));
      expect(expectOk(create(' It answers 200. ')).ticket.acceptanceCriteria).toEqual([
        'It answers 200.',
      ]);
      const refused = create('It answers\u200B 200.');
      expect(refused.ok ? undefined : refused.error.code).toBe('InvalidAcceptanceCriteria');
    });

    it('rejects a lane it does not know with UnknownLane', () => {
      const deps = someDeps();
      const result = createTicket(deps, aNewTicket(deps, { lane: 'qa' }));
      expect(result.ok ? undefined : result.error.code).toBe('UnknownLane');
    });

    it('reports the title first, then the description, then the lane', () => {
      const deps = someDeps();
      const codeOf = (fields: Partial<Parameters<typeof createTicket>[1]>) => {
        const result = createTicket(deps, aNewTicket(deps, fields));
        return result.ok ? undefined : result.error.code;
      };
      expect(codeOf({ title: '', description: '\u0000', lane: 'qa' })).toBe('InvalidName');
      expect(codeOf({ description: '\u0000', lane: 'qa' })).toBe('InvalidTicketDescription');
    });

    it('gives each ticket a different ID', () => {
      const deps = someDeps();
      const first = expectOk(createTicket(deps, aNewTicket(deps, { title: 'One' })));
      const second = expectOk(createTicket(deps, aNewTicket(deps, { title: 'Two' })));
      expect(first.ticket.id).not.toBe(second.ticket.id);
    });

    it('makes the same decision from the same seed', () => {
      const decide = (): unknown => {
        const deps = someDeps(42);
        return createTicket(deps, aNewTicket(deps, { title: 'Same' }));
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

  describe('submitForReview', () => {
    it('asks for a review without a run and records TicketSubmittedForReview', () => {
      const deps = someDeps();
      const ticket = aTicketThenLater(deps, 'InProgress');
      const now = deps.clock.nowEpochMs();
      expect(expectOk(submitForReview(deps, ticket))).toStrictEqual({
        ticket: { ...baseOf(ticket), status: 'InReview', reviewRequestedAtEpochMs: now },
        events: [
          {
            type: 'TicketSubmittedForReview',
            version: 1,
            occurredAtEpochMs: now,
            payload: { ticketId: ticket.id },
          },
        ],
      });
    });
  });

  describe('resumeWork', () => {
    it.each(['InQa', 'InReview'] as const)(
      'starts a new build run from %s and records TicketWorkResumed',
      (from) => {
        const deps = someDeps();
        const ticket = aTicketThenLater(deps, from);
        const now = deps.clock.nowEpochMs();
        const decision = expectOk(resumeWork(deps, ticket));
        const { runId } = decision.ticket;
        expect(ticket).not.toMatchObject({ runId });
        expect(decision).toStrictEqual({
          ticket: { ...baseOf(ticket), status: 'InProgress', runId, startedAtEpochMs: now },
          events: [
            {
              type: 'TicketWorkResumed',
              version: 1,
              occurredAtEpochMs: now,
              payload: { ticketId: ticket.id, runId },
            },
          ],
        });
      },
    );
  });

  describe('approve', () => {
    it('finishes the ticket, keeps the reviewer and records TicketApproved, then TicketDone', () => {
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
          {
            type: 'TicketDone',
            version: 1,
            occurredAtEpochMs: now,
            payload: { ticketId: ticket.id },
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

  describe('returnForConflict', () => {
    it('sends the ticket back to a new build run and records TicketMergeConflicted', () => {
      const deps = someDeps();
      const ticket = aTicketThenLater(deps, 'InReview');
      const now = deps.clock.nowEpochMs();
      const decision = expectOk(returnForConflict(deps, ticket));
      const { runId } = decision.ticket;
      expect(decision).toStrictEqual({
        ticket: { ...baseOf(ticket), status: 'InProgress', runId, startedAtEpochMs: now },
        events: [
          {
            type: 'TicketMergeConflicted',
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
