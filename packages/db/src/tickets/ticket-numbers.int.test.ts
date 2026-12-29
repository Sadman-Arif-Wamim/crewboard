// Ticket numbers on real Postgres (ADR 0057): people creating tickets while others approve plans.
import { approveBriefPlan, createTicket } from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import { eventCatalogue } from '@crewboard/domain';
import type { BriefId, OrgId, PlanProposalId, ProjectId, UserId } from '@crewboard/kernel';
import { systemClock as clock, systemIdGenerator as ids } from '@crewboard/kernel/system';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { briefStoreIn } from '../plans/brief-store.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import {
  aBrief,
  anOrganization,
  aPlanProposal,
  aQueuedPlannerJob,
  aReadyProject,
  aTicket,
  aUser,
} from '../test-support/seed.ts';
import { withOrgTransaction } from '../transaction.ts';
import { ticketStoreIn } from './ticket-store.ts';

const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const tracer = createRecordingTracer();
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const options = () => ({ signal: AbortSignal.timeout(30_000) });
const planTitles = Array.from({ length: 10 }, (_, index) => `Planned ${String(index)}`);

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

interface Place {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly userId: UserId;
}

async function aProject(): Promise<Place> {
  const orgId = await anOrganization(postgres.owner, ids);
  const userId = await aUser(postgres.owner, ids);
  return { orgId, userId, projectId: await aReadyProject(postgres.owner, ids, orgId, 'DEMO') };
}

/** Creates a ticket as the create route does, and answers its key. */
async function create(place: Place, title: string): Promise<string> {
  const created = await withOrgTransaction(
    postgres.app,
    place.orgId,
    (transaction) =>
      createTicket(
        { clock, ids, tracer, store: ticketStoreIn(transaction, eventStore) },
        {
          ...{ projectId: place.projectId, createdBy: place.userId, title, description: '' },
          ...{ lane: 'backend', traceId },
        },
      ),
    options(),
  );
  if (!created.ok) {
    throw new Error(created.error.message);
  }
  return created.value.ticket.key;
}

/** A brief whose proposal waits for a decision, with a plan of ten tickets. */
async function aProposal(place: Place) {
  const { orgId, projectId, userId } = place;
  const briefId = await aBrief(postgres.owner, ids, { orgId, projectId, submittedBy: userId });
  const jobId = await aQueuedPlannerJob(postgres.owner, ids, {
    ...{ orgId, projectId, briefId, queuedAtEpochMs: clock.nowEpochMs() },
  });
  const proposalId = await aPlanProposal(postgres.owner, ids, {
    ...{ orgId, projectId, briefId, jobId, titles: planTitles },
  });
  return { briefId, proposalId };
}

/** Approves the plan as the route does, and answers its tickets' keys in the plan's order. */
async function approve(
  place: Place,
  plan: { readonly briefId: BriefId; readonly proposalId: PlanProposalId },
): Promise<readonly (string | undefined)[]> {
  const approved = await withOrgTransaction(
    postgres.app,
    place.orgId,
    (transaction) =>
      approveBriefPlan(
        { clock, ids, tracer, store: briefStoreIn(transaction, eventStore) },
        { ...plan, projectId: place.projectId, decidedBy: place.userId, traceId },
      ),
    options(),
  );
  if (!approved.ok) {
    throw new Error(approved.error.message);
  }
  return approved.value.ticketIds.map((id) => approved.value.ticketKeys.get(id));
}

describe('ticket numbers', () => {
  // Five rounds, because one could miss an order in which two transactions wait for each other.
  it('are never shared while people create tickets and approve plans at once', async () => {
    for (let round = 0; round < 5; round += 1) {
      const place = await aProject();
      const plans = [await aProposal(place), await aProposal(place)];
      const creates = (from: number) =>
        Array.from({ length: 10 }, (_, index) => create(place, `Made ${String(from + index)}`));

      const [first, approvals, second] = await Promise.all([
        Promise.all(creates(0)),
        Promise.all(plans.map((plan) => approve(place, plan))),
        Promise.all(creates(10)),
      ]);

      const all = [...first, ...approvals.flat(), ...second];
      expect(all.toSorted()).toEqual(
        Array.from({ length: 40 }, (_, index) => `DEMO-${String(index + 1)}`).toSorted(),
      );
      for (const keys of approvals) {
        // An approval holds the project from its start, so its tickets follow one another.
        const start = Number(keys[0]?.slice('DEMO-'.length));
        expect(keys).toEqual(planTitles.map((_, index) => `DEMO-${String(start + index)}`));
      }
      const stored = await postgres.owner.query<{ title: string }>(
        `SELECT title FROM tickets WHERE project_id = $1 AND title LIKE 'Planned %'
         ORDER BY number`,
        [place.projectId],
      );
      expect(stored.rows.map((row) => row.title)).toEqual([...planTitles, ...planTitles]);
    }
  }, 120_000);

  it('are counted for each project alone', async () => {
    const place = await aProject();
    const otherProject = await aReadyProject(postgres.owner, ids, place.orgId, 'OTHER');
    expect(await create(place, 'One')).toBe('DEMO-1');
    expect(await create({ ...place, projectId: otherProject }, 'One')).toBe('OTHER-1');
    expect(await create(place, 'Two')).toBe('DEMO-2');
  });

  it('go on after a transaction that failed, without a number being used twice', async () => {
    const place = await aProject();
    expect(await create(place, 'One')).toBe('DEMO-1');
    await expect(
      withOrgTransaction(
        postgres.app,
        place.orgId,
        async (transaction) => {
          await createTicket(
            { clock, ids, tracer, store: ticketStoreIn(transaction, eventStore) },
            {
              ...{ projectId: place.projectId, createdBy: place.userId, title: 'Lost' },
              ...{ description: '', lane: 'backend', traceId },
            },
          );
          throw new Error('The idempotency record failed.');
        },
        options(),
      ),
    ).rejects.toThrow('The idempotency record failed.');
    expect(await create(place, 'Two')).toBe('DEMO-2');
  });

  it('are given to a ticket of the release before, which names none', async () => {
    const place = await aProject();
    expect(await create(place, 'One')).toBe('DEMO-1');
    // The seed's INSERT is that release's own, column for column.
    const { orgId, projectId } = place;
    const ticketId = await aTicket(postgres.owner, ids, { orgId, projectId });
    const stored = await postgres.owner.query('SELECT number FROM tickets WHERE id = $1', [
      ticketId,
    ]);
    expect(stored.rows).toEqual([{ number: 2 }]);
    expect(await create(place, 'Three')).toBe('DEMO-3');
  });
});
