import { defaultRoleLimits } from '@crewboard/domain';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OrgId } from '@crewboard/kernel';
import { createCrewboardClient } from '@crewboard/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UnexpectedAnswer, type ClaimedJob } from './api.ts';
import { runApi } from './run-api.ts';
import { claimedContract } from './test-support/contract.ts';

const orgIdResult = OrgId.parse('01936d8a-0000-7000-8000-000000000001');
if (!orgIdResult.ok) {
  throw new Error('Expected a valid organization ID.');
}
const orgId = orgIdResult.value;
const credential = 'crewboard_runner_example-credential-not-a-real-secret-xxxxxxx';
const signal = new AbortController().signal;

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

interface Sent {
  readonly method: string;
  readonly path: string;
  readonly headers: Headers;
  readonly body: string;
}

function anApi(answer: () => Response) {
  const sent: Sent[] = [];
  const client = createCrewboardClient({
    baseUrl: 'http://crewboard.example',
    maxAttempts: 1,
    fetch: async (request) => {
      sent.push({
        method: request.method,
        path: new URL(request.url).pathname,
        headers: request.headers,
        body: await request.text(),
      });
      return answer();
    },
  });
  let keys = 0;
  return { api: runApi(client, orgId, credential, () => `key-${String((keys += 1))}`), sent };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
  });
const problem = (status: number, code: string, detail = code) =>
  json(status, { status, code, title: code, detail });

let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'crewboard-run-api-'));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

describe('runApi', () => {
  it('reads the ticket with the fencing token, and takes a stale lease as lost', async () => {
    const ticket = {
      title: 'Add a greeting',
      description: 'script: add-greeting',
      lane: 'backend',
      notes: 'Example notes.',
    };
    const { api, sent } = anApi(() => json(200, ticket));
    expect(await api.ticketOf(job, signal)).toEqual({ kind: 'ticket', ticket });
    expect(sent[0]?.path).toBe(`/v1/orgs/${orgId}/stage-jobs/${job.id}/ticket`);
    expect(sent[0]?.headers.get('crewboard-fencing-token')).toBe('3');
    expect(sent[0]?.headers.get('authorization')).toBe(`Bearer ${credential}`);

    expect(await anApi(() => problem(409, 'StaleLease')).api.ticketOf(job, signal)).toEqual({
      kind: 'lost',
    });
    expect(
      await anApi(() => problem(401, 'RunnerUnauthenticated')).api.ticketOf(job, signal),
    ).toEqual({ kind: 'revoked' });
    await expect(
      anApi(() => problem(500, 'Internal')).api.ticketOf(job, signal),
    ).rejects.toBeInstanceOf(UnexpectedAnswer);
  });

  it('reads a planner’s brief with the fencing token, and takes a stale lease as lost', async () => {
    const brief = { title: 'A greeting', text: 'script: plan-brief' };
    const { api, sent } = anApi(() => json(200, brief));
    expect(await api.briefOf(job, signal)).toEqual({ kind: 'brief', brief });
    expect(sent[0]?.path).toBe(`/v1/orgs/${orgId}/stage-jobs/${job.id}/brief`);
    expect(sent[0]?.headers.get('crewboard-fencing-token')).toBe('3');

    expect(await anApi(() => problem(409, 'StaleLease')).api.briefOf(job, signal)).toEqual({
      kind: 'lost',
    });
    await expect(
      anApi(() => problem(500, 'Internal')).api.briefOf(job, signal),
    ).rejects.toBeInstanceOf(UnexpectedAnswer);
  });

  it('gets the run’s capability token as the lease’s holder, or learns the lease is lost', async () => {
    const body = { token: 'example-capability-token', expires_at: '2027-01-15T09:00:00.000Z' };
    const { api, sent } = anApi(() => json(200, body));
    expect(await api.capabilityOf(job, signal)).toEqual({
      kind: 'capability',
      token: body.token,
      expiresAt: body.expires_at,
    });
    expect(sent[0]).toMatchObject({
      method: 'GET',
      path: `/v1/orgs/${orgId}/stage-jobs/${job.id}/capability-token`,
    });
    expect(sent[0]?.headers.get('crewboard-fencing-token')).toBe('3');
    expect(sent[0]?.headers.get('authorization')).toBe(`Bearer ${credential}`);

    const answerTo = (response: Response) => anApi(() => response).api.capabilityOf(job, signal);
    expect(await answerTo(problem(409, 'StaleLease'))).toEqual({ kind: 'lost' });
    expect(await answerTo(problem(401, 'RunnerUnauthenticated'))).toEqual({ kind: 'revoked' });
    await expect(answerTo(problem(500, 'Internal'))).rejects.toBeInstanceOf(UnexpectedAnswer);
  });

  it('sends progress with the token, and tells the job’s limit from a lost lease', async () => {
    const entries = [{ kind: 'message', text: 'Example.' }] as const;
    const { api, sent } = anApi(() => json(200, { stored: 1 }));
    expect(await api.sendProgress(job, entries, signal)).toBe('stored');
    expect(JSON.parse(sent[0]?.body ?? '')).toEqual({ fencing_token: 3, entries });
    expect(sent[0]?.headers.get('idempotency-key')).toBe('key-1');

    const answerTo = (response: Response) =>
      anApi(() => response).api.sendProgress(job, entries, signal);
    expect(await answerTo(problem(409, 'ProgressLimitReached'))).toBe('limit-reached');
    expect(await answerTo(problem(409, 'StaleLease'))).toBe('lost');
    expect(await answerTo(problem(400, 'InvalidProgress'))).toBe('refused');
  });

  it('pushes the bundle as its own bytes, with the token in a header and one key', async () => {
    const bundlePath = join(folder, 'branch.bundle');
    await writeFile(bundlePath, '# v2 git bundle\nexample bytes');
    const commit = 'beef'.padEnd(40, '1');
    const { api, sent } = anApi(() => json(200, { commit }));

    expect(await api.pushBranch(job, bundlePath, signal)).toEqual({ kind: 'pushed', commit });
    expect(sent[0]).toMatchObject({
      method: 'PUT',
      path: `/v1/orgs/${orgId}/stage-jobs/${job.id}/branch`,
      body: '# v2 git bundle\nexample bytes',
    });
    expect(sent[0]?.headers.get('content-type')).toBe('application/x-git-bundle');
    expect(sent[0]?.headers.get('crewboard-fencing-token')).toBe('3');
    expect(sent[0]?.headers.get('idempotency-key')).toBe('key-1');
  });

  it('answers a branch that is too large, refused, or pushed after the lease was lost', async () => {
    const bundlePath = join(folder, 'branch.bundle');
    await writeFile(bundlePath, 'example');
    const answerTo = (response: Response) =>
      anApi(() => response).api.pushBranch(job, bundlePath, signal);
    expect(await answerTo(problem(413, 'RunBranchTooLarge'))).toEqual({ kind: 'too-large' });
    expect(await answerTo(problem(422, 'RunBranchRefused', 'It carries main.'))).toEqual({
      kind: 'refused',
      message: 'It carries main.',
    });
    expect(await answerTo(problem(409, 'LeaseExpired'))).toEqual({ kind: 'lost' });
  });
});
