import { defaultRoleLimits, defaultRunnerEngines } from '@crewboard/domain';
import { OrgId } from '@crewboard/kernel';
import { createCrewboardClient } from '@crewboard/sdk';
import { describe, expect, it } from 'vitest';
import { failedRun } from './run-work.ts';
import {
  pairingApi,
  repositoryApi,
  stageJobApi,
  UnexpectedAnswer,
  type ClaimedJob,
} from './api.ts';
import { claimedContract } from './test-support/contract.ts';

const orgIdResult = OrgId.parse('01936d8a-0000-7000-8000-000000000001');
if (!orgIdResult.ok) {
  throw new Error('Expected a valid organization ID.');
}
const orgId = orgIdResult.value;
const credential = 'crewboard_runner_example-credential-not-a-real-secret-xxxxxxx';
const signal = new AbortController().signal;

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | null;
  readonly idempotencyKey: string | null;
  readonly body: unknown;
}

/** A client whose every request gets `answer`, recording what was sent. */
function aClient(answer: () => Response) {
  const sent: Sent[] = [];
  const client = createCrewboardClient({
    baseUrl: 'http://crewboard.example',
    maxAttempts: 1,
    fetch: async (request) => {
      const text = await request.text();
      sent.push({
        method: request.method,
        path: new URL(request.url).pathname,
        authorization: request.headers.get('authorization'),
        idempotencyKey: request.headers.get('idempotency-key'),
        body: text === '' ? undefined : JSON.parse(text),
      });
      return answer();
    },
  });
  return { client, sent };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
  });

const problem = (status: number, code: string) => json(status, { status, code, title: code });

const job: ClaimedJob = {
  id: '01936d8a-0000-7000-8000-000000000010',
  projectId: '01936d8a-0000-7000-8000-000000000011',
  ticketId: '01936d8a-0000-7000-8000-000000000012',
  briefId: null,
  runId: '01936d8a-0000-7000-8000-000000000013',
  stage: 'build',
  attempt: 1,
  engine: 'sim',
  contract: claimedContract('builder'),
  baseCommit: 'c0ffee'.padEnd(40, '0'),
  baseRunId: null,
  fencingToken: 3,
  leaseDurationMs: 30_000,
  limits: defaultRoleLimits.builder,
  baseTestsPassed: false,
  traceparent: null,
};

let keys = 0;
const settings = { mostBesideTurnMs: 60_000, downloadsDependencies: true };
const newKey = () => `key-${String((keys += 1))}`;

describe('stageJobApi', () => {
  it('claims with the credential and a key of its own, and reads the job and lease', async () => {
    const { client, sent } = aClient(() =>
      json(200, {
        job: {
          id: job.id,
          kind: 'ticket',
          project_id: job.projectId,
          ticket_id: job.ticketId,
          brief_id: null,
          run_id: job.runId,
          stage: 'build',
          attempt: 1,
          engine: 'sim',
          contract: {
            version: job.contract.version,
            instructions: job.contract.instructions,
            permissions: { change_files: true, run_commands: false, use_network: false },
          },
          limits: { time_minutes: 60, steps: 300, output_mib: 64 },
          base_tests_passed: false,
          base_commit: job.baseCommit,
          base_run_id: null,
          traceparent: null,
        },
        lease: {
          fencing_token: 3,
          expires_at: '2027-01-15T08:00:30.000Z',
          lease_duration_ms: 30_000,
        },
      }),
    );
    expect(
      await stageJobApi(client, orgId, credential, settings, newKey).claim(
        defaultRunnerEngines,
        signal,
      ),
    ).toEqual({
      kind: 'claimed',
      job,
    });
    expect(sent).toEqual([
      {
        method: 'POST',
        path: `/v1/orgs/${orgId}/stage-jobs/claim`,
        authorization: `Bearer ${credential}`,
        idempotencyKey: expect.stringMatching(/^key-\d+$/) as unknown,
        body: { engines: ['sim'], beside_turn_ms: 60_000, downloads_dependencies: true },
      },
    ]);
  });

  it('says why it claims nothing, for the Agents page', async () => {
    const { client, sent } = aClient(() => new Response(null, { status: 204 }));
    const api = stageJobApi(client, orgId, credential, settings, newKey);
    expect(await api.claim([], signal, 'sandbox_outdated')).toEqual({ kind: 'none' });
    expect(sent[0]?.body).toMatchObject({ engines: [], problem: 'sandbox_outdated' });
  });

  it('answers nothing to claim, a revoked credential, and throws on anything else', async () => {
    const claimWith = (response: Response) =>
      stageJobApi(aClient(() => response).client, orgId, credential, settings, newKey).claim(
        defaultRunnerEngines,
        signal,
      );
    expect(await claimWith(new Response(null, { status: 204 }))).toEqual({ kind: 'none' });
    expect(await claimWith(problem(401, 'RunnerUnauthenticated'))).toEqual({ kind: 'revoked' });
    await expect(claimWith(problem(500, 'InternalError'))).rejects.toBeInstanceOf(UnexpectedAnswer);
  });

  it('sends how many requests were allowed and refused with either outcome', async () => {
    const { client, sent } = aClient(() => new Response(null, { status: 204 }));
    const api = stageJobApi(client, orgId, credential, settings, newKey);
    const permissions = { allowed: 4, refused: 2 };
    await api.complete(job, { ...failedRun('agent_silent', 'Example.'), permissions }, signal);
    await api.complete(
      job,
      { outcome: 'succeeded', change: null, test: { status: 'not_configured' }, permissions },
      signal,
    );
    expect(sent.map(({ body }) => body)).toMatchObject([
      { outcome: 'failed', permissions },
      { outcome: 'succeeded', permissions },
    ]);
  });

  it('sends the fencing token with each write on the job, and a new key each time', async () => {
    const { client, sent } = aClient(() => new Response(null, { status: 204 }));
    const api = stageJobApi(client, orgId, credential, settings, newKey);
    expect(
      await api.complete(job, failedRun('agent_failed', 'The agent stopped.'), signal),
    ).toEqual({ kind: 'done' });
    expect(await api.release(job, 'shutdown', signal)).toEqual({ kind: 'done' });
    expect(sent.map(({ path, body }) => ({ path, body }))).toEqual([
      {
        path: `/v1/orgs/${orgId}/stage-jobs/${job.id}/complete`,
        body: {
          fencing_token: 3,
          outcome: 'failed',
          reason: 'agent_failed',
          message: 'The agent stopped.',
          change: null,
          test: null,
        },
      },
      {
        path: `/v1/orgs/${orgId}/stage-jobs/${job.id}/release`,
        body: { fencing_token: 3, reason: 'shutdown' },
      },
    ]);
    expect(sent[0]?.idempotencyKey).not.toBe(sent[1]?.idempotencyKey);
  });

  it('takes a stale, expired or unknown job as a lost lease', async () => {
    for (const [status, code] of [
      [409, 'StaleLease'],
      [409, 'LeaseExpired'],
      [404, 'StageJobNotFound'],
    ] as const) {
      const api = stageJobApi(
        aClient(() => problem(status, code)).client,
        orgId,
        credential,
        settings,
        newKey,
      );
      expect(await api.renew(job, signal)).toEqual({ kind: 'lost', code });
    }
  });
});

describe('repositoryApi', () => {
  it('fetches the bundle with the credential and the fencing token, as a stream', async () => {
    const requests: Request[] = [];
    const client = createCrewboardClient({
      baseUrl: 'http://crewboard.example',
      maxAttempts: 1,
      fetch: (request) => {
        requests.push(request);
        return Promise.resolve(
          new Response('example bundle', {
            status: 200,
            headers: { 'content-type': 'application/x-git-bundle', 'content-length': '14' },
          }),
        );
      },
    });

    const answer = await repositoryApi(client, orgId, credential).fetchRepository(job, signal);

    if (answer.kind !== 'bundle') {
      throw new Error(`Expected a bundle, got ${answer.kind}.`);
    }
    expect(answer.sizeBytes).toBe(14);
    expect(await new Response(answer.body).text()).toBe('example bundle');
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
      `/v1/orgs/${orgId}/stage-jobs/${job.id}/repository`,
    ]);
    expect(requests[0]?.headers.get('authorization')).toBe(`Bearer ${credential}`);
    expect(requests[0]?.headers.get('crewboard-fencing-token')).toBe('3');
  });

  it('tells an unavailable base commit from a lost lease and a revoked credential', async () => {
    const fetchWith = (response: Response) =>
      repositoryApi(aClient(() => response).client, orgId, credential).fetchRepository(job, signal);
    expect(await fetchWith(problem(409, 'BaseCommitUnavailable'))).toEqual({
      kind: 'unavailable',
    });
    expect(await fetchWith(problem(409, 'StaleLease'))).toEqual({
      kind: 'lost',
      code: 'StaleLease',
    });
    expect(await fetchWith(problem(404, 'StageJobNotFound'))).toEqual({
      kind: 'lost',
      code: 'StageJobNotFound',
    });
    expect(await fetchWith(problem(401, 'RunnerUnauthenticated'))).toEqual({ kind: 'revoked' });
    await expect(fetchWith(problem(503, 'BundleBuildsBusy'))).rejects.toBeInstanceOf(
      UnexpectedAnswer,
    );
  });
});

describe('pairingApi', () => {
  it('asks to pair by name, with no credential, and reads the code and poll interval', async () => {
    const { client, sent } = aClient(() =>
      json(201, {
        pairing_id: 'pairing-1',
        code: 'KDPW-7QXM',
        poll_secret: 'example-poll-secret',
        expires_at: '2027-01-15T08:10:00.000Z',
        poll_interval_seconds: 5,
      }),
    );
    expect(
      await pairingApi(client, orgId).requestPairing('runner-1', defaultRunnerEngines, signal),
    ).toEqual({
      kind: 'requested',
      pairing: {
        pairingId: 'pairing-1',
        code: 'KDPW-7QXM',
        pollSecret: 'example-poll-secret',
        expiresAt: '2027-01-15T08:10:00.000Z',
        pollIntervalMs: 5_000,
      },
    });
    expect(sent[0]).toMatchObject({ authorization: null, body: { name: 'runner-1' } });
  });

  it('polls with the poll secret until it gets the credential', async () => {
    const pairing = {
      pairingId: 'pairing-1',
      code: 'KDPW-7QXM',
      pollSecret: 'example-poll-secret',
      expiresAt: '2027-01-15T08:10:00.000Z',
      pollIntervalMs: 5_000,
    };
    const answers = [
      json(202, { status: 'waiting' }),
      json(200, { runner_id: 'runner-id', credential }),
      problem(410, 'PairingExpired'),
    ];
    const { client, sent } = aClient(() => answers.shift() ?? problem(500, 'InternalError'));
    const api = pairingApi(client, orgId);
    expect(await api.pollPairing(pairing, signal)).toEqual({ kind: 'waiting' });
    expect(await api.pollPairing(pairing, signal)).toEqual({
      kind: 'paired',
      runnerId: 'runner-id',
      credential,
    });
    expect(await api.pollPairing(pairing, signal)).toEqual({
      kind: 'gone',
      code: 'PairingExpired',
    });
    expect(sent[0]).toMatchObject({
      path: `/v1/orgs/${orgId}/runner-pairings/pairing-1/claim`,
      authorization: 'Bearer example-poll-secret',
    });
  });

  it('tells an unknown organization apart', async () => {
    const { client } = aClient(() => problem(404, 'OrganizationNotFound'));
    expect(
      await pairingApi(client, orgId).requestPairing('runner-1', defaultRunnerEngines, signal),
    ).toEqual({
      kind: 'unknown-organization',
    });
  });
});
