import { createInMemoryIdentityStore, type InMemoryIdentityStore } from '@crewboard/app/testing';
import type { ReadEvent } from '@crewboard/db';
import { parseOrganizationName, startSession } from '@crewboard/domain';
import { EventId, OrgId, PasskeyId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { sessionCookieName } from '../auth/cookies.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableTicketDeps,
  unavailableStageJobDeps,
} from '../auth/unavailable.ts';
import { buildServer } from '../server.ts';
import { createManualFeedTimers, type ManualFeedTimers } from '../test-support/feed-timers.ts';
import { createFeedHub, type FeedHub } from './hub.ts';
import { feedBatchSize, type FeedEvents } from './stream.ts';

const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
const random = createSeededRandom(41);
const ids = createSeededIdGenerator(clock, random);
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';

let server: FastifyInstance;
let baseUrl: string;
let store: InMemoryIdentityStore;
let hub: FeedHub;
/** Each organization's events, as the event log would return them. */
let log: Map<OrgId, ReadEvent[]>;
let failReads: boolean;
let timers: ManualFeedTimers;
const openFeeds: AbortController[] = [];

const fakeEvents: FeedEvents = {
  read: (orgId, afterSeq, limit) =>
    failReads
      ? Promise.reject(new Error('Example read failure.'))
      : Promise.resolve(
          (log.get(orgId) ?? []).filter((event) => event.seq > afterSeq).slice(0, limit),
        ),
  lastSeq: (orgId) => Promise.resolve(log.get(orgId)?.at(-1)?.seq ?? 0),
};

beforeEach(async () => {
  store = createInMemoryIdentityStore();
  hub = createFeedHub();
  log = new Map();
  failReads = false;
  timers = createManualFeedTimers();
  server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () => Promise.resolve(),
      auth: { ...unavailableAuthDeps(), clock, identityStore: store },
      feed: { ...unavailableFeedDeps(), hub, events: fakeEvents, timers },
      projects: unavailableProjectDeps(),
      runners: unavailableRunnerDeps(),
      stageJobs: unavailableStageJobDeps(),
      tickets: unavailableTicketDeps(),
    },
  );
  baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
});

afterEach(async () => {
  for (const feed of openFeeds.splice(0)) {
    feed.abort();
  }
  await server.close();
});

function expectOk<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

/** A person signed in to a new organization they are a member of; returns their cookie. */
function aMember(orgId: OrgId = OrgId.generate(ids)) {
  const userId = UserId.generate(ids);
  const started = startSession(
    { clock, ids, random },
    { userId, passkeyId: PasskeyId.generate(ids) },
  );
  store.state.sessions.set(Buffer.from(started.token).toString('hex'), {
    session: started.session,
    revokedAtEpochMs: null,
  });
  store.addMembership(orgId, expectOk(parseOrganizationName('Example Org')), userId, 'member');
  return { orgId, userId, cookie: Buffer.from(started.token).toString('base64url') };
}

/** Appends events to the organization's fake log and wakes its feeds, as a notification would. */
function append(orgId: OrgId, count = 1): void {
  const events = log.get(orgId) ?? [];
  for (let n = 0; n < count; n += 1) {
    events.push({
      id: EventId.generate(ids),
      seq: events.length + 1,
      type: 'example.recorded',
      version: 1,
      occurredAt: '2026-12-11T10:00:00.000Z',
      actor: { kind: 'system', component: 'test' },
      traceId,
      payload: { n: events.length + 1 },
    });
  }
  log.set(orgId, events);
  hub.wake(orgId);
}

const frameData = z.record(z.string(), z.unknown());

interface Frame {
  readonly id: string;
  readonly data: Record<string, unknown>;
}

/** Opens a feed and reads its server-sent events one at a time. */
async function openFeed(
  orgId: string,
  options: { cookie?: string; lastEventId?: string; after?: string } = {},
) {
  const controller = new AbortController();
  openFeeds.push(controller);
  const query = options.after === undefined ? '' : `?after=${options.after}`;
  const response = await fetch(`${baseUrl}/v1/orgs/${orgId}/events/stream${query}`, {
    headers: {
      ...(options.cookie === undefined ? {} : { cookie: `${sessionCookieName}=${options.cookie}` }),
      ...(options.lastEventId === undefined ? {} : { 'last-event-id': options.lastEventId }),
    },
    signal: controller.signal,
  });
  // Taken on the first read, so a refused request's problem body can still be read as JSON.
  const buffered: { text: string; reader?: ReadableStreamDefaultReader<string> | undefined } = {
    text: '',
  };
  /** The next event, or `undefined` once the server has ended the stream. */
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
        return {
          id: field('id') ?? '',
          data: frameData.parse(JSON.parse(field('data') ?? 'null')),
        };
      }
      buffered.reader ??= response.body?.pipeThrough(new TextDecoderStream()).getReader();
      const chunk = await buffered.reader?.read();
      if (chunk === undefined || chunk.done) {
        return undefined;
      }
      buffered.text += chunk.value;
    }
  }
  return {
    response,
    next,
    close: () => {
      controller.abort();
    },
  };
}

describe('GET /v1/orgs/{org_id}/events/stream', () => {
  it('streams upcast envelopes with event-stream headers, starting after the latest event', async () => {
    const member = aMember();
    append(member.orgId, 2);
    const feed = await openFeed(member.orgId, { cookie: member.cookie });

    expect(feed.response.status).toBe(200);
    expect(feed.response.headers.get('content-type')).toBe('text/event-stream');
    expect(feed.response.headers.get('cache-control')).toBe('no-store');
    expect(feed.response.headers.get('x-accel-buffering')).toBe('no');
    expect(feed.response.headers.get('content-encoding')).toBeNull();
    expect(feed.response.headers.get('x-request-id')).not.toBeNull();

    append(member.orgId);
    const third = log.get(member.orgId)?.[2];
    expect(await feed.next()).toEqual({
      id: '3',
      data: {
        id: third?.id,
        org_id: member.orgId,
        seq: 3,
        type: 'example.recorded',
        version: 1,
        occurred_at: '2026-12-11T10:00:00.000Z',
        actor: { kind: 'system', component: 'test' },
        trace_id: traceId,
        payload: { n: 3 },
      },
    });
  });

  it('starts after ?after on a first connection', async () => {
    const member = aMember();
    append(member.orgId, 3);
    const feed = await openFeed(member.orgId, { cookie: member.cookie, after: '1' });
    expect((await feed.next())?.id).toBe('2');
    expect((await feed.next())?.id).toBe('3');
  });

  it('resumes after Last-Event-ID, which wins over ?after', async () => {
    const member = aMember();
    append(member.orgId, 4);
    const feed = await openFeed(member.orgId, {
      cookie: member.cookie,
      after: '1',
      lastEventId: '3',
    });
    expect((await feed.next())?.id).toBe('4');
  });

  it('sends every event of a backlog larger than one batch, in order, once', async () => {
    const member = aMember();
    append(member.orgId, feedBatchSize * 2 + 5);
    const feed = await openFeed(member.orgId, { cookie: member.cookie, after: '0' });
    for (let seq = 1; seq <= feedBatchSize * 2 + 5; seq += 1) {
      expect((await feed.next())?.id).toBe(String(seq));
    }
    append(member.orgId);
    expect((await feed.next())?.id).toBe(String(feedBatchSize * 2 + 6));
  });

  it('goes past the events of a newer release, whole batches of them too', async () => {
    const member = aMember();
    append(member.orgId, feedBatchSize + 3);
    const events = log.get(member.orgId) ?? [];
    log.set(
      member.orgId,
      events.map((event) =>
        event.seq > 1 && event.seq < feedBatchSize + 3
          ? { ...event, type: 'example.of_a_newer_release', payload: {}, isUnknown: true }
          : event,
      ),
    );
    const feed = await openFeed(member.orgId, { cookie: member.cookie, after: '0' });
    expect((await feed.next())?.id).toBe('1');
    expect((await feed.next())?.id).toBe(String(feedBatchSize + 3));
  });

  it("sends nothing on another organization's notification", async () => {
    const member = aMember();
    const other = aMember();
    const feed = await openFeed(member.orgId, { cookie: member.cookie });
    append(other.orgId, 2);
    append(member.orgId);
    expect(await feed.next()).toMatchObject({ id: '1', data: { org_id: member.orgId } });
  });

  it('checks membership before sending, and ends the stream once it is gone', async () => {
    const member = aMember();
    const feed = await openFeed(member.orgId, { cookie: member.cookie });
    append(member.orgId);
    expect((await feed.next())?.id).toBe('1');

    store.state.memberships.delete(`${member.orgId}/${member.userId}`);
    append(member.orgId);
    expect(await feed.next()).toBeUndefined();
  });

  it('ends the stream when a read fails, so the client reconnects', async () => {
    const member = aMember();
    const feed = await openFeed(member.orgId, { cookie: member.cookie });
    failReads = true;
    hub.wake(member.orgId);
    expect(await feed.next()).toBeUndefined();
  });

  it('ends open streams when the server closes', async () => {
    const member = aMember();
    const feed = await openFeed(member.orgId, { cookie: member.cookie });
    await server.close();
    expect(await feed.next()).toBeUndefined();
  });

  it.each([
    ['no session', {}, 401, 'Unauthenticated'],
    ['an invalid Last-Event-ID', { lastEventId: '-1' }, 400, 'InvalidFeedPosition'],
    ['an invalid ?after', { after: '1.5' }, 400, 'InvalidFeedPosition'],
  ])('refuses a request with %s', async (_case, options, status, code) => {
    const member = aMember();
    const feed = await openFeed(member.orgId, {
      ...options,
      ...('lastEventId' in options || 'after' in options ? { cookie: member.cookie } : {}),
    });
    expect(feed.response.status).toBe(status);
    expect(await feed.response.json()).toMatchObject({ code });
  });

  it('refuses a person who is not a member of the organization', async () => {
    const member = aMember();
    const other = aMember();
    const feed = await openFeed(other.orgId, { cookie: member.cookie });
    expect(feed.response.status).toBe(403);
    expect(await feed.response.json()).toMatchObject({ code: 'NotAMember' });
  });

  it('refuses an organization ID that is not one', async () => {
    const member = aMember();
    const feed = await openFeed('not-an-id', { cookie: member.cookie });
    expect(feed.response.status).toBe(400);
    expect(await feed.response.json()).toMatchObject({ code: 'InvalidId' });
  });
});
