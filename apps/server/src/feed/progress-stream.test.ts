// A job's progress stream over a real socket and an in-memory reader (ADR 0038): entries as they
// arrive, resuming after the last one, `event: done` once the job ends, and who may open it.
import { runJobNotFound, runNotFound, type ProgressRecord, type RunReader } from '@crewboard/app';
import { createInMemoryIdentityStore, type InMemoryIdentityStore } from '@crewboard/app/testing';
import { parseOrganizationName, startSession } from '@crewboard/domain';
import { err, ok, OrgId, PasskeyId, RunId, StageJobId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sessionCookieName } from '../auth/cookies.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableStageJobDeps,
  unavailableTicketDeps,
} from '../auth/unavailable.ts';
import { buildServer } from '../server.ts';
import { createManualFeedTimers } from '../test-support/feed-timers.ts';
import { createFeedHub, type FeedHub } from './hub.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const random = createSeededRandom(43);
const ids = createSeededIdGenerator(clock, random);

let server: FastifyInstance;
let baseUrl: string;
let store: InMemoryIdentityStore;
let progressHub: FeedHub;
let entries: ProgressRecord[];
let jobEnded: boolean;
const openStreams: AbortController[] = [];

const orgId = OrgId.generate(ids);
const runId = RunId.generate(ids);
const jobId = StageJobId.generate(ids);

const reader: RunReader = {
  read: () => Promise.reject(new Error('Runs are not read here.')),
  readProgress: (inOrg, inRun, job, page) => {
    if (inOrg !== orgId || inRun !== runId) {
      return Promise.resolve(err(runNotFound));
    }
    if (job !== jobId) {
      return Promise.resolve(err(runJobNotFound));
    }
    return Promise.resolve(
      ok({
        entries: entries.filter((entry) => entry.seq > page.afterSeq).slice(0, page.limit),
        jobEnded,
      }),
    );
  },
};

beforeEach(async () => {
  store = createInMemoryIdentityStore();
  progressHub = createFeedHub();
  entries = [];
  jobEnded = false;
  server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () => Promise.resolve(),
      auth: { ...unavailableAuthDeps(), clock, identityStore: store },
      feed: { ...unavailableFeedDeps(), timers: createManualFeedTimers() },
      projects: unavailableProjectDeps(),
      runners: unavailableRunnerDeps(),
      stageJobs: { ...unavailableStageJobDeps(), runReader: reader, progressHub },
      tickets: unavailableTicketDeps(),
    },
  );
  baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
});

afterEach(async () => {
  for (const stream of openStreams.splice(0)) {
    stream.abort();
  }
  await server.close();
});

/** A person signed in, a member of `inOrg`; returns their cookie. */
function aMember(inOrg: OrgId = orgId): string {
  const userId = UserId.generate(ids);
  const started = startSession(
    { clock, ids, random },
    { userId, passkeyId: PasskeyId.generate(ids) },
  );
  store.state.sessions.set(Buffer.from(started.token).toString('hex'), {
    session: started.session,
    revokedAtEpochMs: null,
  });
  const name = parseOrganizationName('Example Org');
  if (!name.ok) {
    throw new Error('Expected a valid organization name.');
  }
  store.addMembership(inOrg, name.value, userId, 'member');
  return Buffer.from(started.token).toString('base64url');
}

/** Stores messages after the last entry and wakes the streams, as a notification would. */
function report(...texts: string[]): void {
  for (const text of texts) {
    entries.push({
      seq: entries.length + 1,
      recordedAtEpochMs: clock.nowEpochMs(),
      entry: { kind: 'message', text },
    });
  }
  progressHub.wake(orgId);
}

interface Frame {
  readonly event: string | undefined;
  readonly id: string | undefined;
  readonly data: unknown;
}

async function openStream(
  path: string,
  options: {
    readonly cookie?: string;
    readonly after?: string;
    readonly lastEventId?: string;
  } = {},
) {
  const controller = new AbortController();
  openStreams.push(controller);
  const query = options.after === undefined ? '' : `?after=${options.after}`;
  const response = await fetch(`${baseUrl}${path}${query}`, {
    headers: {
      ...(options.cookie === undefined ? {} : { cookie: `${sessionCookieName}=${options.cookie}` }),
      ...(options.lastEventId === undefined ? {} : { 'last-event-id': options.lastEventId }),
    },
    signal: controller.signal,
  });
  const buffered: { text: string; reader?: ReadableStreamDefaultReader<string> | undefined } = {
    text: '',
  };
  /** The next frame, skipping heartbeats; undefined once the server has ended the stream. */
  async function next(): Promise<Frame | undefined> {
    for (;;) {
      const end = buffered.text.indexOf('\n\n');
      if (end !== -1) {
        const block = buffered.text.slice(0, end);
        buffered.text = buffered.text.slice(end + 2);
        const field = (name: string) =>
          block
            .split('\n')
            .find((line) => line.startsWith(`${name}: `))
            ?.slice(name.length + 2);
        const data = field('data');
        if (data === undefined) {
          continue;
        }
        return { event: field('event'), id: field('id'), data: JSON.parse(data) };
      }
      buffered.reader ??= response.body?.pipeThrough(new TextDecoderStream()).getReader();
      const chunk = await buffered.reader?.read();
      if (chunk === undefined || chunk.done) {
        return undefined;
      }
      buffered.text += chunk.value;
    }
  }
  return { response, next };
}

const streamPath = `/v1/orgs/${orgId}/runs/${runId}/jobs/${jobId}/progress/stream`;

describe('GET …/runs/{run_id}/jobs/{job_id}/progress/stream', () => {
  it('streams the session from its first entry, then each entry as it arrives', async () => {
    report('<img src=x onerror="alert(1)">');
    const stream = await openStream(streamPath, { cookie: aMember() });

    expect(stream.response.status).toBe(200);
    expect(stream.response.headers.get('content-type')).toBe('text/event-stream');
    expect(stream.response.headers.get('x-accel-buffering')).toBe('no');
    expect(await stream.next()).toEqual({
      event: undefined,
      id: '1',
      data: {
        seq: 1,
        recorded_at: new Date(clock.nowEpochMs()).toISOString(),
        entry: { kind: 'message', text: '<img src=x onerror="alert(1)">' },
      },
    });

    report('Running the tests.');
    expect(await stream.next()).toMatchObject({ id: '2', data: { seq: 2 } });
  });

  it('resumes after Last-Event-ID, which wins over after', async () => {
    report('one', 'two', 'three');
    const stream = await openStream(streamPath, {
      cookie: aMember(),
      after: '0',
      lastEventId: '2',
    });

    expect(await stream.next()).toMatchObject({ id: '3' });
  });

  it('sends done once the job has ended and every entry is sent, then closes', async () => {
    report('one', 'two');
    const stream = await openStream(streamPath, { cookie: aMember(), after: '1' });
    expect(await stream.next()).toMatchObject({ id: '2' });

    jobEnded = true;
    progressHub.wake(orgId);

    expect(await stream.next()).toEqual({ event: 'done', id: undefined, data: {} });
    expect(await stream.next()).toBeUndefined();
  });

  it('refuses a visitor, a person of another organization, and a job that is not the run’s', async () => {
    const signedOut = await openStream(streamPath);
    expect(signedOut.response.status).toBe(401);

    const outsider = await openStream(streamPath, { cookie: aMember(OrgId.generate(ids)) });
    expect(outsider.response.status).toBe(403);

    const otherJob = await openStream(
      `/v1/orgs/${orgId}/runs/${runId}/jobs/${StageJobId.generate(ids)}/progress/stream`,
      { cookie: aMember() },
    );
    expect(otherJob.response.status).toBe(404);
    expect(await otherJob.response.json()).toMatchObject({ code: 'StageJobNotFound' });

    const badStart = await openStream(streamPath, { cookie: aMember(), after: '-1' });
    expect(badStart.response.status).toBe(400);
  });
});
