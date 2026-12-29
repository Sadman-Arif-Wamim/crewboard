import {
  OrgId,
  ProjectId,
  RunnerId,
  RunnerPairingId,
  StageJobId,
  TicketId,
  UserId,
} from '@crewboard/kernel';
import {
  createManualCancellation,
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { defaultRunnerEngines, type RequestedPairing } from '@crewboard/domain';
import { describe, expect, it } from 'vitest';
import { createRecordingTracer } from '../testing.ts';
import { exampleTicketKey } from '../tickets/test-support.ts';
import { approveRunnerPairing, claimRunnerPairing, requestRunnerPairing } from './pairing.ts';
import {
  authenticateRunnerRequest,
  listPendingPairings,
  listRunners,
  revokeRunner,
} from './runners.ts';
import { createInMemoryRunners } from './test-support.ts';

const startEpochMs = 1_800_000_000_000;
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
/** A caller's signal that never aborts. */
const neverAborts = createManualCancellation().signal;

function aSetup() {
  const clock = createManualClock({ startEpochMs });
  const random = createSeededRandom(17);
  const ids = createSeededIdGenerator(clock, random);
  const runners = createInMemoryRunners();
  const tracer = createRecordingTracer();
  const orgId = OrgId.generate(ids);
  runners.addOrganization(orgId);
  const person = UserId.generate(ids);
  const deps = { clock, ids, random, registry: runners.registry, tracer };
  const store = runners.storeFor(orgId);
  const approveDeps = { clock, store, codes: runners.codes, tracer };
  return { clock, ids, runners, tracer, orgId, person, deps, store, approveDeps };
}

type Setup = ReturnType<typeof aSetup>;

async function aRequest(setup: Setup, name = 'build-box'): Promise<RequestedPairing> {
  const requested = await requestRunnerPairing(
    setup.deps,
    { orgId: setup.orgId, name, engines: defaultRunnerEngines },
    neverAborts,
  );
  if (!requested.ok) {
    throw new Error(requested.error.message);
  }
  return requested.value;
}

function approve(setup: Setup, pairingId: RunnerPairingId, code: string) {
  return approveRunnerPairing(setup.approveDeps, {
    pairingId,
    approvedBy: setup.person,
    code,
  });
}

function claim(setup: Setup, requested: RequestedPairing, pollSecret = requested.pollSecret) {
  return claimRunnerPairing(
    setup.deps,
    { orgId: setup.orgId, pairingId: requested.pairing.id, pollSecret, traceId },
    neverAborts,
  );
}

/** A runner paired from start to finish; answers it and its credential. */
async function aPairedRunner(setup: Setup, name = 'build-box') {
  const requested = await aRequest(setup, name);
  await approve(setup, requested.pairing.id, requested.code);
  const claimed = await claim(setup, requested);
  if (!claimed.ok || claimed.value.kind !== 'claimed') {
    throw new Error('Expected the runner to claim its credential.');
  }
  return claimed.value;
}

describe('requestRunnerPairing', () => {
  it('stores a pending request with the parsed name', async () => {
    const setup = aSetup();
    const requested = await aRequest(setup, '  build-box ');
    expect(setup.runners.pairing(requested.pairing.id)).toMatchObject({
      status: 'pending',
      name: 'build-box',
    });
    expect(setup.tracer.spans).toContainEqual(
      expect.objectContaining({ name: 'app.requestRunnerPairing' }),
    );
  });

  it('refuses a bad name, an unknown organization, and more than 20 waiting', async () => {
    const setup = aSetup();
    expect(
      await requestRunnerPairing(
        setup.deps,
        { orgId: setup.orgId, name: '', engines: defaultRunnerEngines },
        neverAborts,
      ),
    ).toMatchObject({ ok: false, error: { code: 'InvalidRunnerName' } });
    expect(
      await requestRunnerPairing(
        setup.deps,
        { orgId: OrgId.generate(setup.ids), name: 'build-box', engines: defaultRunnerEngines },
        neverAborts,
      ),
    ).toMatchObject({ ok: false, error: { code: 'OrganizationNotFound' } });
    for (let index = 0; index < 20; index += 1) {
      await aRequest(setup);
    }
    expect(
      await requestRunnerPairing(
        setup.deps,
        { orgId: setup.orgId, name: 'one-more', engines: defaultRunnerEngines },
        neverAborts,
      ),
    ).toMatchObject({ ok: false, error: { code: 'TooManyPairingRequests' } });
  });
});

describe('approveRunnerPairing', () => {
  it('approves with the code typed in any case and spacing', async () => {
    const setup = aSetup();
    const requested = await aRequest(setup);
    const typed = ` ${requested.code.toLowerCase().replace('-', ' ')} `;
    expect(await approve(setup, requested.pairing.id, typed)).toMatchObject({
      ok: true,
      value: { status: 'approved', approvedBy: setup.person },
    });
    expect(setup.runners.pairing(requested.pairing.id)?.status).toBe('approved');
  });

  it('counts each wrong code, and locks the request after 5', async () => {
    const setup = aSetup();
    const requested = await aRequest(setup);
    for (let left = 4; left >= 0; left -= 1) {
      expect(await approve(setup, requested.pairing.id, 'AAAA-AAAA')).toMatchObject({
        ok: false,
        error: { code: 'PairingCodeMismatch', attemptsLeft: left },
      });
    }
    expect(setup.runners.failedAttempts(requested.pairing.id)).toBe(5);
    expect(await approve(setup, requested.pairing.id, requested.code)).toMatchObject({
      ok: false,
      error: { code: 'PairingLocked' },
    });
    expect(setup.runners.failedAttempts(requested.pairing.id)).toBe(5);
  });

  it('refuses an unknown request without counting anything', async () => {
    const setup = aSetup();
    const unknown = RunnerPairingId.generate(setup.ids);
    expect(await approve(setup, unknown, 'AAAA-AAAA')).toMatchObject({
      ok: false,
      error: { code: 'PairingNotFound' },
    });
    expect(setup.runners.failedAttempts(unknown)).toBe(0);
  });

  it('refuses a request of another organization', async () => {
    const setup = aSetup();
    const requested = await aRequest(setup);
    const otherOrg = OrgId.generate(setup.ids);
    expect(
      await approveRunnerPairing(
        { ...setup.approveDeps, store: setup.runners.storeFor(otherOrg) },
        { pairingId: requested.pairing.id, approvedBy: setup.person, code: requested.code },
      ),
    ).toMatchObject({ ok: false, error: { code: 'PairingNotFound' } });
  });
});

describe('claimRunnerPairing', () => {
  it('tells the runner to wait until a person approves, then hands out its credential once', async () => {
    const setup = aSetup();
    const requested = await aRequest(setup);
    expect(await claim(setup, requested)).toEqual({ ok: true, value: { kind: 'waiting' } });
    await approve(setup, requested.pairing.id, requested.code);
    setup.clock.advanceMs(1_000);
    const claimed = await claim(setup, requested);
    expect(claimed).toMatchObject({
      ok: true,
      value: {
        kind: 'claimed',
        runner: {
          orgId: setup.orgId,
          name: 'build-box',
          approvedBy: setup.person,
          pairedAtEpochMs: startEpochMs + 1_000,
        },
        eventSeq: 1,
      },
    });
    expect(claimed.ok && claimed.value.kind === 'claimed' && claimed.value.credential).toHaveLength(
      32,
    );
    expect(await claim(setup, requested)).toMatchObject({
      ok: false,
      error: { code: 'PairingAlreadyClaimed' },
    });
    expect(setup.runners.events).toEqual(['runner.paired']);
  });

  it('refuses a wrong poll secret as if the request did not exist', async () => {
    const setup = aSetup();
    const requested = await aRequest(setup);
    await approve(setup, requested.pairing.id, requested.code);
    expect(await claim(setup, requested, new Uint8Array(32))).toMatchObject({
      ok: false,
      error: { code: 'PairingNotFound' },
    });
  });

  it('refuses once the request expires, approved or not', async () => {
    const setup = aSetup();
    const requested = await aRequest(setup);
    await approve(setup, requested.pairing.id, requested.code);
    setup.clock.advanceMs(600_000);
    expect(await claim(setup, requested)).toMatchObject({
      ok: false,
      error: { code: 'PairingExpired' },
    });
  });
});

describe('listPendingPairings', () => {
  it('lists the requests a person may still approve', async () => {
    const setup = aSetup();
    const waiting = await aRequest(setup, 'waiting');
    const approved = await aRequest(setup, 'approved');
    await approve(setup, approved.pairing.id, approved.code);
    const locked = await aRequest(setup, 'locked');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await approve(setup, locked.pairing.id, 'AAAA-AAAA');
    }
    const deps = { clock: setup.clock, registry: setup.runners.registry, tracer: setup.tracer };
    expect(
      (await listPendingPairings(deps, setup.orgId, neverAborts)).map((pairing) => pairing.name),
    ).toEqual(['waiting']);
    expect(waiting.pairing.status).toBe('pending');
    setup.clock.advanceMs(600_000);
    expect(await listPendingPairings(deps, setup.orgId, neverAborts)).toEqual([]);
  });
});

describe('listRunners', () => {
  it('pages through runners with each one’s status now', async () => {
    const setup = aSetup();
    const first = await aPairedRunner(setup, 'first');
    setup.clock.advanceMs(60_000);
    const second = await aPairedRunner(setup, 'second');
    setup.clock.advanceMs(60_000);
    const deps = { clock: setup.clock, registry: setup.runners.registry, tracer: setup.tracer };
    const ordered = [first.runner, second.runner].sort((a, b) => a.id.localeCompare(b.id));
    const page = await listRunners(
      deps,
      { orgId: setup.orgId, afterId: undefined, limit: 1 },
      neverAborts,
    );
    expect(page.runners.map(({ runner }) => runner.id)).toEqual([ordered[0]?.id]);
    expect(page.nextAfterId).toBe(ordered[0]?.id);
    const all = await listRunners(
      deps,
      { orgId: setup.orgId, afterId: undefined, limit: 50 },
      neverAborts,
    );
    expect(all.nextAfterId).toBeUndefined();
    expect(
      Object.fromEntries(all.runners.map(({ runner, status }) => [runner.name, status])),
    ).toEqual({ first: 'offline', second: 'idle' });
  });

  it('shows a runner holding an unexpired lease as working on its job', async () => {
    const setup = aSetup();
    const paired = await aPairedRunner(setup);
    const job = {
      jobId: StageJobId.generate(setup.ids),
      projectId: ProjectId.generate(setup.ids),
      ticketId: TicketId.generate(setup.ids),
      ticketKey: exampleTicketKey(),
      ticketTitle: 'Add a health endpoint',
      stage: 'build',
      leaseExpiresAtEpochMs: setup.clock.nowEpochMs() + 30_000,
    };
    setup.runners.setCurrentJob(paired.runner.id, job);
    const deps = { clock: setup.clock, registry: setup.runners.registry, tracer: setup.tracer };
    const list = () =>
      listRunners(deps, { orgId: setup.orgId, afterId: undefined, limit: 50 }, neverAborts);

    expect((await list()).runners).toEqual([
      { runner: paired.runner, status: 'working', currentJob: job },
    ]);
    setup.clock.advanceMs(30_000);
    expect((await list()).runners).toEqual([
      { runner: paired.runner, status: 'idle', currentJob: undefined },
    ]);
  });
});

describe('revokeRunner', () => {
  it('revokes the runner, records it, and stops its credential working', async () => {
    const setup = aSetup();
    const paired = await aPairedRunner(setup);
    const deps = { clock: setup.clock, store: setup.store, tracer: setup.tracer };
    expect(
      await revokeRunner(deps, { runnerId: paired.runner.id, revokedBy: setup.person, traceId }),
    ).toEqual({ ok: true, value: { eventSeq: 2 } });
    expect(setup.runners.events).toEqual(['runner.paired', 'runner.revoked']);
    expect(
      await authenticateRunnerRequest(
        { clock: setup.clock, registry: setup.runners.registry, tracer: setup.tracer },
        { orgId: setup.orgId, credential: paired.credential },
        neverAborts,
      ),
    ).toMatchObject({ ok: false, error: { code: 'RunnerUnauthenticated' } });
    expect(
      await revokeRunner(deps, { runnerId: paired.runner.id, revokedBy: setup.person, traceId }),
    ).toMatchObject({ ok: false, error: { code: 'RunnerNotFound' } });
  });
});

describe('authenticateRunnerRequest', () => {
  it('accepts the credential only in its own organization', async () => {
    const setup = aSetup();
    const paired = await aPairedRunner(setup);
    const deps = { clock: setup.clock, registry: setup.runners.registry, tracer: setup.tracer };
    expect(
      await authenticateRunnerRequest(
        deps,
        { orgId: setup.orgId, credential: paired.credential },
        neverAborts,
      ),
    ).toMatchObject({ ok: true, value: { id: paired.runner.id } });
    expect(
      await authenticateRunnerRequest(
        deps,
        { orgId: OrgId.generate(setup.ids), credential: paired.credential },
        neverAborts,
      ),
    ).toMatchObject({ ok: false, error: { code: 'RunnerUnauthenticated' } });
    expect(
      await authenticateRunnerRequest(
        deps,
        { orgId: setup.orgId, credential: new Uint8Array(32) },
        neverAborts,
      ),
    ).toMatchObject({ ok: false, error: { code: 'RunnerUnauthenticated' } });
  });

  it('records when the runner was seen, at most every 30 seconds', async () => {
    const setup = aSetup();
    const paired = await aPairedRunner(setup);
    const deps = { clock: setup.clock, registry: setup.runners.registry, tracer: setup.tracer };
    const input = { orgId: setup.orgId, credential: paired.credential };
    setup.clock.advanceMs(29_999);
    expect(await authenticateRunnerRequest(deps, input, neverAborts)).toMatchObject({
      ok: true,
      value: { lastSeenAtEpochMs: startEpochMs },
    });
    expect(setup.runners.runner(paired.runner.id)?.lastSeenAtEpochMs).toBe(startEpochMs);
    setup.clock.advanceMs(1);
    expect(await authenticateRunnerRequest(deps, input, neverAborts)).toMatchObject({
      ok: true,
      value: { lastSeenAtEpochMs: startEpochMs + 30_000 },
    });
    expect(setup.runners.runner(paired.runner.id)?.lastSeenAtEpochMs).toBe(startEpochMs + 30_000);
    expect(RunnerId.parse(paired.runner.id).ok).toBe(true);
  });
});

describe('the runner use cases', () => {
  it('each record one span named for the use case', async () => {
    const setup = aSetup();
    const paired = await aPairedRunner(setup);
    const deps = { clock: setup.clock, registry: setup.runners.registry, tracer: setup.tracer };
    await listRunners(deps, { orgId: setup.orgId, afterId: undefined, limit: 5 }, neverAborts);
    await listPendingPairings(deps, setup.orgId, neverAborts);
    await authenticateRunnerRequest(
      deps,
      { orgId: setup.orgId, credential: paired.credential },
      neverAborts,
    );
    await revokeRunner(
      { clock: setup.clock, store: setup.store, tracer: setup.tracer },
      { runnerId: paired.runner.id, revokedBy: setup.person, traceId },
    );
    expect(setup.tracer.spans.map((span) => span.name)).toEqual([
      'app.requestRunnerPairing',
      'app.approveRunnerPairing',
      'app.claimRunnerPairing',
      'app.listRunners',
      'app.listPendingPairings',
      'app.authenticateRunner',
      'app.revokeRunner',
    ]);
  });

  it('refuses a page size outside 1 to 100, and reads the page after a cursor', async () => {
    const setup = aSetup();
    const first = await aPairedRunner(setup, 'first');
    const second = await aPairedRunner(setup, 'second');
    const deps = { clock: setup.clock, registry: setup.runners.registry, tracer: setup.tracer };
    await expect(
      listRunners(deps, { orgId: setup.orgId, afterId: undefined, limit: 0 }, neverAborts),
    ).rejects.toThrow(RangeError);
    const [earlier, later] = [first.runner, second.runner].sort((a, b) => a.id.localeCompare(b.id));
    const after = await listRunners(
      deps,
      { orgId: setup.orgId, afterId: earlier?.id, limit: 5 },
      neverAborts,
    );
    expect(after.runners.map(({ runner }) => runner.id)).toEqual([later?.id]);
  });

  it('hands the store the revocation, with who revoked the runner and when', async () => {
    const setup = aSetup();
    const paired = await aPairedRunner(setup);
    setup.clock.advanceMs(5_000);
    const revoked: unknown[] = [];
    const store = {
      ...setup.store,
      revoke: (event: unknown, recordedTraceId: string) => {
        revoked.push({ event, recordedTraceId });
        return Promise.resolve({ eventSeq: 7 });
      },
    };
    expect(
      await revokeRunner(
        { clock: setup.clock, store, tracer: setup.tracer },
        { runnerId: paired.runner.id, revokedBy: setup.person, traceId },
      ),
    ).toEqual({ ok: true, value: { eventSeq: 7 } });
    expect(revoked).toEqual([
      {
        event: {
          type: 'RunnerRevoked',
          version: 1,
          occurredAtEpochMs: startEpochMs + 5_000,
          payload: { orgId: setup.orgId, runnerId: paired.runner.id, revokedBy: setup.person },
        },
        recordedTraceId: traceId,
      },
    ]);
  });
});
