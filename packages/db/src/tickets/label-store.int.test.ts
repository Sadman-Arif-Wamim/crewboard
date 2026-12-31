import { addLabel, removeLabel } from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import { eventCatalogue, maxLabelsPerTicket } from '@crewboard/domain';
import type { OrgId, ProjectId, TicketId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { aPopulatedOrganization, aReadyProject, aTicketIn } from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { queryRunnerOf, withOrgTransaction } from '../transaction.ts';
import { labelStoreIn } from './label-store.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(59));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const options = () => ({ signal: AbortSignal.timeout(20_000) });

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

interface Labelled {
  readonly orgId: OrgId;
  readonly userId: UserId;
  /** A project of its own, without the label the seed makes. */
  readonly projectId: ProjectId;
  /** One draft, and one in review: planned tickets are never drafts. */
  readonly tickets: readonly [TicketId, TicketId];
}

async function aProjectWithTickets(): Promise<Labelled> {
  const { orgId, userId } = await aPopulatedOrganization(postgres.owner, ids);
  const projectId = await aReadyProject(postgres.owner, ids, orgId);
  const at = { orgId, projectId, userId };
  return {
    ...at,
    tickets: [
      await aTicketIn(postgres.owner, ids, { ...at, status: 'Draft' }),
      await aTicketIn(postgres.owner, ids, { ...at, status: 'InReview' }),
    ],
  };
}

/** Changes one label in a transaction of its own, as the route does. */
function change(
  use: typeof addLabel | typeof removeLabel,
  { orgId, projectId, userId }: Labelled,
  ticketId: TicketId,
  label: string,
) {
  return withOrgTransaction(
    postgres.app,
    orgId,
    (transaction) =>
      use(
        { clock, store: labelStoreIn(transaction, eventStore), tracer: createRecordingTracer() },
        { projectId, ticketId, label, changedBy: userId, traceId },
      ),
    options(),
  );
}

function rowsOf({ orgId, projectId }: Labelled, sql: string) {
  return withOrgTransaction(
    postgres.app,
    orgId,
    async (transaction) => (await queryRunnerOf(transaction).query(sql, [projectId])).rows,
    options(),
  );
}

const namesIn = (project: Labelled) =>
  rowsOf(project, 'SELECT name FROM project_labels WHERE project_id = $1 ORDER BY key');

describe('labelStoreIn', () => {
  it('labels tickets in any status, and drops a label with its last ticket', async () => {
    const project = await aProjectWithTickets();
    const [draft, inReview] = project.tickets;
    expect(await change(addLabel, project, draft, 'API')).toMatchObject({
      ok: true,
      value: { ticket: { revision: 1 }, labels: ['API'], eventSeq: 1 },
    });
    // The other spelling is the same label.
    expect(await change(addLabel, project, inReview, 'api')).toMatchObject({
      ok: true,
      value: { ticket: { status: 'InReview' }, labels: ['API'], eventSeq: 2 },
    });
    expect(await namesIn(project)).toEqual([{ name: 'API' }]);
    await change(removeLabel, project, draft, 'Api');
    expect(await namesIn(project)).toEqual([{ name: 'API' }]);
    await change(removeLabel, project, inReview, 'API');
    expect(await namesIn(project)).toEqual([]);
    const events = await rowsOf(
      project,
      "SELECT type, payload FROM events WHERE payload->>'project_id' = $1::text ORDER BY seq",
    );
    expect(events).toHaveLength(4);
    expect(events[0]).toEqual({
      type: 'ticket.edited',
      payload: {
        ...{ org_id: project.orgId, project_id: project.projectId, ticket_id: draft },
        ...{ edited_by: project.userId, fields: ['labels'] },
      },
    });
  });

  it('keeps the limit when people add labels at the same time', async () => {
    const project = await aProjectWithTickets();
    const [ticketId] = project.tickets;
    const results = await Promise.all(
      Array.from({ length: maxLabelsPerTicket + 2 }, (_, index) =>
        change(addLabel, project, ticketId, `label ${String(index)}`),
      ),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(maxLabelsPerTicket);
    expect(results.filter((result) => !result.ok)).toMatchObject([
      { error: { code: 'LabelLimitReached' } },
      { error: { code: 'LabelLimitReached' } },
    ]);
    expect(await namesIn(project)).toHaveLength(maxLabelsPerTicket);
  });

  it('survives one ticket losing a label while another gets it', async () => {
    const project = await aProjectWithTickets();
    const [first, second] = project.tickets;
    for (let round = 0; round < 10; round += 1) {
      await change(addLabel, project, first, 'bug');
      const [removed, added] = await Promise.all([
        change(removeLabel, project, first, 'bug'),
        change(addLabel, project, second, 'bug'),
      ]);
      expect([removed.ok, added.ok]).toEqual([true, true]);
      expect(await namesIn(project)).toEqual([{ name: 'bug' }]);
      await change(removeLabel, project, second, 'bug');
    }
  });

  it('refuses another organization’s ticket as if its project did not exist', async () => {
    const [own, other] = [await aProjectWithTickets(), await aProjectWithTickets()];
    expect(
      await change(addLabel, { ...other, orgId: own.orgId }, other.tickets[0], 'bug'),
    ).toMatchObject({ ok: false, error: { code: 'ProjectNotFound' } });
    expect(await namesIn(other)).toEqual([]);
  });
});
