import { createHash } from 'node:crypto';
import {
  defaultRunnerEngines,
  approvePairing,
  decideRevokeRunner,
  decideRunnerPaired,
  eventCatalogue,
  parseRunnerName,
  requestPairing,
  type RequestedPairing,
} from '@crewboard/domain';
import {
  LeaseId,
  OrgId,
  ProjectId,
  RunnerId,
  TicketId,
  type Clock,
  type UserId,
} from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { anOrganization, aQueuedStageJob, aUser } from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { stringField } from '../rows.ts';
import { queryRunnerOf, withOrgTransaction } from '../transaction.ts';
import { createRunnerRegistry } from './runner-registry.ts';
import { runnerStoreIn } from './runner-store.ts';
import { pairingCodes } from './secrets.ts';

const startEpochMs = 1_800_000_000_000;
const clock = createManualClock({ startEpochMs });
const random = createSeededRandom(29);
const ids = createSeededIdGenerator(clock, random);
const eventStore = createEventStore({ clock, ids, catalogue: eventCatalogue });
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const neverAborts = new AbortController().signal;
const options = () => ({ signal: AbortSignal.timeout(10_000) });

let postgres: TestPostgres;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

const registry = () => createRunnerRegistry({ pool: postgres.app, eventStore });

const name = (() => {
  const parsed = parseRunnerName('build-box');
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
})();

/**
 * Asks to pair a runner. `nowEpochMs` is when the registry clears expired requests; the request
 * itself is made at `requestClock`'s time, which is fixed unless a test passes its own.
 */
async function aRequest(
  orgId: OrgId,
  nowEpochMs = startEpochMs,
  requestClock: Clock = clock,
): Promise<RequestedPairing> {
  const requested = await registry().requestPairing(
    orgId,
    nowEpochMs,
    (organization) =>
      requestPairing(
        { clock: requestClock, ids, random },
        { orgId, name, engines: defaultRunnerEngines, organization },
      ),
    neverAborts,
  );
  if (!requested.ok) {
    throw new Error(requested.error.message);
  }
  return requested.value;
}

/** Approves the request as a write route would, in its own transaction. */
function approve(orgId: OrgId, requested: RequestedPairing, approvedBy: UserId, code: string) {
  return withOrgTransaction(
    postgres.app,
    orgId,
    async (transaction) => {
      const store = runnerStoreIn(transaction, eventStore);
      const stored = await store.lockPairing(requested.pairing.id);
      const decided = approvePairing(stored?.pairing, startEpochMs, {
        approvedBy,
        codeMatches: stored !== undefined && pairingCodes.matches(code, stored.codeHash),
      });
      if (decided.ok) {
        await store.saveApproval(decided.value);
      } else if (decided.error.code === 'PairingCodeMismatch') {
        await store.recordWrongCode(requested.pairing.id);
      }
      return decided;
    },
    options(),
  );
}

let claims = 0;

function claim(orgId: OrgId, requested: RequestedPairing, nowEpochMs = startEpochMs + 1_000) {
  return registry().claimPairing(
    {
      orgId,
      pairingId: requested.pairing.id,
      pollSecret: requested.pollSecret,
      runnerId: RunnerId.generate(ids),
      // Each claim makes its own credential, as the use case does.
      credential: new Uint8Array(32).fill((claims += 1)),
      nowEpochMs,
      traceId,
    },
    decideRunnerPaired,
    neverAborts,
  );
}

/** Every column crewboard_app can read of the organization's requests and runners. */
function rowsOf(orgId: OrgId) {
  return withOrgTransaction(
    postgres.app,
    orgId,
    async (transaction) => {
      const runner = queryRunnerOf(transaction);
      const pairings = await runner.query('SELECT * FROM runner_pairings ORDER BY id', []);
      const runners = await runner.query('SELECT * FROM runners ORDER BY id', []);
      const events = await runner.query('SELECT type, payload FROM events ORDER BY seq', []);
      return { pairings: pairings.rows, runners: runners.rows, events: events.rows };
    },
    options(),
  );
}

function sha256(data: Uint8Array | string): Buffer {
  return createHash('sha256').update(data).digest();
}

describe('the runner registry and store', () => {
  it('stores a request with hashes of its code and poll secret, never the secrets', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const requested = await aRequest(orgId);
    const { pairings } = await rowsOf(orgId);
    expect(pairings).toEqual([
      expect.objectContaining({
        id: requested.pairing.id,
        name: 'build-box',
        code_hash: sha256(requested.code.replace('-', '')),
        poll_secret_hash: sha256(requested.pollSecret),
        failed_code_attempts: 0,
        approved_at: null,
      }),
    ]);
    const stored = JSON.stringify(pairings);
    expect(stored).not.toContain(requested.code.replace('-', ''));
  });

  it('refuses a request for an organization that does not exist', async () => {
    const missing = OrgId.generate(ids);
    const answer = await registry().requestPairing(
      missing,
      startEpochMs,
      (organization) =>
        requestPairing(
          { clock, ids, random },
          { orgId: missing, name, engines: defaultRunnerEngines, organization },
        ),
      neverAborts,
    );
    expect(answer).toMatchObject({ ok: false, error: { code: 'OrganizationNotFound' } });
  });

  it('holds at most 20 waiting requests, and clears expired ones to make room', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    for (let index = 0; index < 20; index += 1) {
      await aRequest(orgId);
    }
    await expect(aRequest(orgId)).rejects.toThrow('Too many requests to pair a runner.');
    const later = startEpochMs + 600_000;
    await aRequest(orgId, later);
    expect((await rowsOf(orgId)).pairings).toHaveLength(1);
  });

  it('counts wrong codes, then approves with the right one, typed loosely', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const person = await aUser(postgres.owner, ids);
    const requested = await aRequest(orgId);
    expect(await approve(orgId, requested, person, 'AAAA-AAAA')).toMatchObject({
      ok: false,
      error: { code: 'PairingCodeMismatch', attemptsLeft: 4 },
    });
    const typed = requested.code.toLowerCase().replace('-', ' ');
    expect(await approve(orgId, requested, person, typed)).toMatchObject({
      ok: true,
      value: { status: 'approved', approvedBy: person },
    });
    expect((await rowsOf(orgId)).pairings).toEqual([
      expect.objectContaining({ failed_code_attempts: 1, approved_by: person }),
    ]);
  });

  it('hands out one credential per request, even to two claims racing', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const person = await aUser(postgres.owner, ids);
    const requested = await aRequest(orgId);
    await approve(orgId, requested, person, requested.code);
    const outcomes = await Promise.all([claim(orgId, requested), claim(orgId, requested)]);
    expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual(['claimed', 'unclaimed']);
    const { runners, pairings, events } = await rowsOf(orgId);
    expect(runners).toHaveLength(1);
    const runnerId = stringField(runners[0], 'id');
    expect(pairings).toEqual([expect.objectContaining({ runner_id: runnerId })]);
    expect(events).toEqual([
      {
        type: 'runner.paired',
        payload: { org_id: orgId, runner_id: runnerId, approved_by: person },
      },
    ]);
    const unclaimed = outcomes.find((outcome) => outcome.kind === 'unclaimed');
    expect(unclaimed).toMatchObject({ pairing: { status: 'claimed' } });
  });

  it('claims nothing before approval, after expiry, or with a wrong poll secret', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const person = await aUser(postgres.owner, ids);
    const requested = await aRequest(orgId);
    expect(await claim(orgId, requested)).toMatchObject({
      kind: 'unclaimed',
      pairing: { status: 'pending' },
    });
    await approve(orgId, requested, person, requested.code);
    expect(await claim(orgId, requested, requested.pairing.expiresAtEpochMs)).toMatchObject({
      kind: 'unclaimed',
      pairing: { status: 'approved' },
    });
    expect(await claim(orgId, { ...requested, pollSecret: new Uint8Array(32) })).toEqual({
      kind: 'unclaimed',
      pairing: undefined,
    });
  });

  it('keeps each organization’s requests and runners to itself', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const otherOrg = await anOrganization(postgres.owner, ids);
    const person = await aUser(postgres.owner, ids);
    const requested = await aRequest(orgId);
    await approve(orgId, requested, person, requested.code);
    expect(await approve(otherOrg, requested, person, requested.code)).toMatchObject({
      ok: false,
      error: { code: 'PairingNotFound' },
    });
    expect(await claim(otherOrg, requested)).toEqual({ kind: 'unclaimed', pairing: undefined });
    expect(await rowsOf(otherOrg)).toEqual({ pairings: [], runners: [], events: [] });
  });

  it('finds a runner by its credential only in its organization, until it is revoked', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const otherOrg = await anOrganization(postgres.owner, ids);
    const person = await aUser(postgres.owner, ids);
    const requested = await aRequest(orgId);
    await approve(orgId, requested, person, requested.code);
    const credential = new Uint8Array(32).fill(200);
    const claimed = await registry().claimPairing(
      {
        orgId,
        pairingId: requested.pairing.id,
        pollSecret: requested.pollSecret,
        runnerId: RunnerId.generate(ids),
        credential,
        nowEpochMs: startEpochMs + 1_000,
        traceId,
      },
      decideRunnerPaired,
      neverAborts,
    );
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected the claim to succeed.');
    }
    expect((await rowsOf(orgId)).runners).toEqual([
      expect.objectContaining({ credential_hash: sha256(credential), revoked_at: null }),
    ]);
    expect(await registry().findByCredential(orgId, credential, neverAborts)).toEqual(
      claimed.runner,
    );
    expect(await registry().findByCredential(otherOrg, credential, neverAborts)).toBeUndefined();

    await registry().recordSeen(orgId, claimed.runner.id, startEpochMs + 60_000, neverAborts);
    expect(
      await registry().listRunners(
        orgId,
        startEpochMs + 60_000,
        { afterId: undefined, limit: 10 },
        neverAborts,
      ),
    ).toEqual([
      {
        runner: { ...claimed.runner, lastSeenAtEpochMs: startEpochMs + 60_000 },
        currentJob: undefined,
      },
    ]);

    const revoked = await withOrgTransaction(
      postgres.app,
      orgId,
      async (transaction) => {
        const store = runnerStoreIn(transaction, eventStore);
        const event = decideRevokeRunner(await store.lockRunner(claimed.runner.id), {
          revokedBy: person,
          nowEpochMs: startEpochMs + 90_000,
        });
        if (!event.ok) {
          throw new Error(event.error.message);
        }
        return store.revoke(event.value, traceId);
      },
      options(),
    );
    expect(revoked).toEqual({ eventSeq: 2 });
    expect(await registry().findByCredential(orgId, credential, neverAborts)).toBeUndefined();
    expect(
      await registry().listRunners(
        orgId,
        startEpochMs + 90_000,
        { afterId: undefined, limit: 10 },
        neverAborts,
      ),
    ).toEqual([]);
    expect((await rowsOf(orgId)).events.at(-1)).toEqual({
      type: 'runner.revoked',
      payload: { org_id: orgId, runner_id: claimed.runner.id, revoked_by: person },
    });
  });

  it('lists the requests still waiting for a person, oldest first', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const person = await aUser(postgres.owner, ids);
    // Each request a second after the last, so their order is their age, not their random IDs.
    const requestClock = createManualClock({ startEpochMs });
    const first = await aRequest(orgId, requestClock.nowEpochMs(), requestClock);
    requestClock.advanceMs(1_000);
    const second = await aRequest(orgId, requestClock.nowEpochMs(), requestClock);
    requestClock.advanceMs(1_000);
    const approved = await aRequest(orgId, requestClock.nowEpochMs(), requestClock);
    await approve(orgId, approved, person, approved.code);
    requestClock.advanceMs(1_000);
    const waiting = await registry().listPendingPairings(
      orgId,
      requestClock.nowEpochMs(),
      neverAborts,
    );
    expect(waiting.map((pairing) => pairing.id)).toEqual([first.pairing.id, second.pairing.id]);
    // They expire a second apart too: a request is listed only before its expiry.
    const listedAt = async (epochMs: number) =>
      (await registry().listPendingPairings(orgId, epochMs, neverAborts)).map(
        (pairing) => pairing.id,
      );
    expect(await listedAt(first.pairing.expiresAtEpochMs)).toEqual([second.pairing.id]);
    expect(await listedAt(approved.pairing.expiresAtEpochMs)).toEqual([]);
  });

  it('lists a runner with the job whose lease it holds, until the lease runs out', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const person = await aUser(postgres.owner, ids);
    const requested = await aRequest(orgId);
    await approve(orgId, requested, person, requested.code);
    const claimed = await claim(orgId, requested);
    if (claimed.kind !== 'claimed') {
      throw new Error('Expected the claim to succeed.');
    }
    const [projectId, ticketId] = [ProjectId.generate(ids), TicketId.generate(ids)];
    await postgres.owner.query(
      'INSERT INTO projects (id, org_id, key, name) VALUES ($1, $2, $3, $4)',
      [projectId, orgId, 'EXAMPLE', 'Example Project'],
    );
    await postgres.owner.query(
      `INSERT INTO tickets (id, org_id, project_id, title, description, lane, created_at)
       VALUES ($1, $2, $3, 'Add a health endpoint', '', 'backend', now())`,
      [ticketId, orgId, projectId],
    );
    const jobId = await aQueuedStageJob(postgres.owner, ids, {
      orgId,
      projectId,
      ticketId,
      queuedAtEpochMs: startEpochMs,
    });
    const expiresAtEpochMs = startEpochMs + 30_000;
    await postgres.owner.query(
      `UPDATE stage_jobs SET status = 'leased', fencing_token = 1, lease_id = $2,
         holder_runner_id = $3, lease_expires_at = $4
       WHERE id = $1`,
      [jobId, LeaseId.generate(ids), claimed.runner.id, new Date(expiresAtEpochMs)],
    );
    const listedAt = async (epochMs: number) =>
      (
        await registry().listRunners(orgId, epochMs, { afterId: undefined, limit: 10 }, neverAborts)
      ).map((row) => row.currentJob);

    expect(await listedAt(expiresAtEpochMs - 1)).toEqual([
      {
        jobId,
        projectId,
        ticketId,
        ticketKey: 'EXAMPLE-1',
        ticketTitle: 'Add a health endpoint',
        stage: 'build',
        leaseExpiresAtEpochMs: expiresAtEpochMs,
      },
    ]);
    expect(await listedAt(expiresAtEpochMs)).toEqual([undefined]);
  });
});
