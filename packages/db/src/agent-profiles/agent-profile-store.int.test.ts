import { updateAgentProfile } from '@crewboard/app';
import { createRecordingTracer } from '@crewboard/app/testing';
import { defaultRoleLimits, eventCatalogue, type RoleLimits } from '@crewboard/domain';
import type { OrgId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { whileATicketWriteHoldsTheHead } from '../test-support/held-event-head.ts';
import { anOrganization, aReadyProject, aUser } from '../test-support/seed.ts';
import { withOrgTransaction } from '../transaction.ts';
import { agentProfileStoreIn, createAgentProfileReader } from './agent-profile-store.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(43));
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

const read = (orgId: OrgId) =>
  createAgentProfileReader({ pool: postgres.app }).read(orgId, AbortSignal.timeout(10_000));

const update = (
  orgId: OrgId,
  updatedBy: UserId,
  expectedRevision: number,
  builder: string[],
  limits?: RoleLimits,
) =>
  withOrgTransaction(
    postgres.app,
    orgId,
    (transaction) =>
      updateAgentProfile(
        {
          clock,
          store: agentProfileStoreIn(transaction, eventStore),
          tracer: createRecordingTracer(),
        },
        {
          ...{ orgId, updatedBy, expectedRevision },
          engines: { planner: ['sim'], builder, qa: ['sim'] },
          ...(limits === undefined ? {} : { limits }),
          traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        },
      ),
    { signal: AbortSignal.timeout(10_000) },
  );

describe('the agent profile store', () => {
  it('answers the default until an edit, then the edit, for its organization alone', async () => {
    const [orgId, other] = [
      await anOrganization(postgres.owner, ids),
      await anOrganization(postgres.owner, ids),
    ];
    const userId = await aUser(postgres.owner, ids);
    expect((await read(orgId)).revision).toBe(0);

    const qa = { timeMinutes: 20, steps: 50, outputMib: 8 };
    const limits = { ...defaultRoleLimits, qa };
    expect((await update(orgId, userId, 0, ['alt-sim', 'sim'], limits)).ok).toBe(true);
    expect((await update(orgId, userId, 1, ['sim', 'alt-sim'])).ok).toBe(true);

    expect(await read(orgId)).toEqual({
      revision: 2,
      engines: { planner: ['sim'], builder: ['sim', 'alt-sim'], qa: ['sim'] },
      // The second edit had none, so it kept these.
      limits,
    });
    expect(await read(other)).toMatchObject({ revision: 0, limits: defaultRoleLimits });
    const events = await postgres.owner.query<{ type: string; payload: unknown }>(
      'SELECT type, payload FROM events WHERE org_id = $1 ORDER BY seq',
      [orgId],
    );
    expect(events.rows).toMatchObject([
      { type: 'agent_profile.updated', payload: { revision: 1, builder: ['alt-sim', 'sim'] } },
      { type: 'agent_profile.updated', payload: { revision: 2, updated_by: userId } },
    ]);
  });

  it('saves an edit while a ticket write holds the event log’s head', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const userId = await aUser(postgres.owner, ids);
    const projectId = await aReadyProject(postgres.owner, ids, orgId);
    expect((await update(orgId, userId, 0, ['sim'])).ok).toBe(true);

    const edit = await whileATicketWriteHoldsTheHead(
      postgres,
      { clock, ids, eventStore },
      { orgId, projectId, userId },
      () => update(orgId, userId, 1, ['alt-sim']),
    );
    expect(edit.ok).toBe(true);
    expect(await read(orgId)).toMatchObject({ revision: 2, engines: { builder: ['alt-sim'] } });
    const events = await postgres.owner.query<{ type: string }>(
      'SELECT type FROM events WHERE org_id = $1 ORDER BY seq',
      [orgId],
    );
    expect(events.rows.map(({ type }) => type)).toEqual([
      'agent_profile.updated',
      'ticket.created',
      'agent_profile.updated',
    ]);
  });

  it('lets one of several edits of the same revision through, the first one included', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const userId = await aUser(postgres.owner, ids);
    const edits = await Promise.all(
      Array.from({ length: 5 }, (_, n) => update(orgId, userId, 0, [`engine-${String(n)}`])),
    );
    expect(edits.filter((edit) => edit.ok)).toHaveLength(1);
    expect((await read(orgId)).revision).toBe(1);
  });
});
