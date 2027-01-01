import {
  createEventStore,
  createIdentityStore,
  createMemberReader,
  createPool,
  memberStoreIn,
  outboxChannel,
  withOrgTransaction,
  type DatabasePool,
  type RunningNotifications,
} from '@crewboard/db';
import { explainReadEvents } from '@crewboard/db/testing';
import { eventCatalogue, eventType } from '@crewboard/domain';
import type { OrgId } from '@crewboard/kernel';
import { systemClock, systemIdGenerator, systemRandom } from '@crewboard/kernel/system';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import { createFeedHub } from './hub.ts';
import { aSignedUpPerson } from '../test-support/sign-up.ts';
import { systemFeedTimers } from './timers.ts';
import { createFeedEvents, startFeedNotifications } from './wiring.ts';

// Runs against the migrated Compose stack, like server.int.test.ts: people sign up for real, so
// sessions, memberships and row-level security are Postgres's own. The superuser pool only
// forges notifications, counts connections and refreshes statistics.
const databaseUrl = process.env['CREWBOARD_DATABASE_URL'];
const superuserUrl = process.env['CREWBOARD_MIGRATION_DATABASE_URL'];
if (databaseUrl === undefined || superuserUrl === undefined) {
  throw new Error(
    'Set CREWBOARD_DATABASE_URL and CREWBOARD_MIGRATION_DATABASE_URL to run the server integration tests.',
  );
}

/** Unique to this test, so the Compose stack's own server is not counted with it. */
const listenerName = 'crewboard-feed-int-test';
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const catalogue = { ...eventCatalogue, 'example.recorded': eventType(z.unknown()) };
const eventStore = createEventStore({ clock: systemClock, ids: systemIdGenerator, catalogue });

let app: DatabasePool;
let superuser: DatabasePool;
let server: FastifyInstance;
let notifications: RunningNotifications;
let baseUrl: string;
const openFeeds: AbortController[] = [];

const identityStore = () => createIdentityStore({ pool: app, eventStore, clock: systemClock });

beforeAll(async () => {
  const pool = (connectionString: string): DatabasePool =>
    createPool({
      connectionString,
      applicationName: 'crewboard-server-test',
      onIdleConnectionError: () => undefined,
    });
  app = pool(databaseUrl);
  superuser = pool(superuserUrl);
  const hub = createFeedHub();
  const progressHub = createFeedHub();
  server = await buildServer(
    { logLevel: 'silent', requestTimeoutMs: 10_000 },
    {
      checkDatabase: () => Promise.resolve(),
      auth: { ...unavailableAuthDeps(), identityStore: identityStore() },
      feed: {
        hub,
        events: createFeedEvents(app, eventStore),
        // Short, so a revoked session is noticed within the test's time.
        limits: { ...unavailableFeedDeps().limits, heartbeatIntervalMs: 1_000 },
        timers: systemFeedTimers,
      },
      projects: unavailableProjectDeps(),
      runners: unavailableRunnerDeps(),
      stageJobs: { ...unavailableStageJobDeps(), progressHub },
      tickets: unavailableTicketDeps(),
    },
  );
  notifications = startFeedNotifications({
    connectionString: databaseUrl,
    applicationName: listenerName,
    hub,
    progressHub,
    random: systemRandom,
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
  });
  baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  await listeningConnections(1);
});

afterAll(async () => {
  for (const feed of openFeeds.splice(0)) {
    feed.abort();
  }
  await server.close();
  await notifications.stop();
  await Promise.all([app.end(), superuser.end()]);
});

/** Waits until this test's listener has exactly `count` connections in Postgres. */
async function listeningConnections(count: number): Promise<number> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const result = await superuser.query<{ count: string }>(
      'SELECT count(*) FROM pg_stat_activity WHERE application_name = $1',
      [listenerName],
    );
    const found = Number(result.rows[0]?.count);
    if (found === count || Date.now() > deadline) {
      return found;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Appends `count` events to the organization, each in its own committed transaction. */
async function append(orgId: OrgId, count = 1): Promise<void> {
  for (let n = 0; n < count; n += 1) {
    await withOrgTransaction(
      app,
      orgId,
      async (transaction) => {
        const appended = await eventStore.append(transaction, {
          type: 'example.recorded',
          version: 1,
          actor: { kind: 'system', component: 'test' },
          traceId,
          payload: { n },
        });
        if (!appended.ok) {
          throw new Error(appended.error.message);
        }
      },
      { signal: AbortSignal.timeout(10_000) },
    );
  }
}

const frameData = z.object({ org_id: z.string(), seq: z.number(), type: z.string() });

interface Frame {
  readonly id: string;
  readonly data: { readonly org_id: string; readonly seq: number; readonly type: string };
}

async function openFeed(
  orgId: OrgId,
  cookie: string,
  position: { lastEventId?: string; after?: string } = {},
) {
  const controller = new AbortController();
  openFeeds.push(controller);
  const query = position.after === undefined ? '' : `?after=${position.after}`;
  const response = await fetch(`${baseUrl}/v1/orgs/${orgId}/events/stream${query}`, {
    headers: {
      cookie: `${sessionCookieName}=${cookie}`,
      ...(position.lastEventId === undefined ? {} : { 'last-event-id': position.lastEventId }),
    },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
  });
  const buffered: {
    text: string;
    comments: number;
    reader?: ReadableStreamDefaultReader<string> | undefined;
  } = { text: '', comments: 0 };
  /** The next event; heartbeat comments are counted and skipped. */
  async function next(): Promise<Frame> {
    for (;;) {
      const end = buffered.text.indexOf('\n\n');
      if (end !== -1) {
        const block = buffered.text.slice(0, end);
        buffered.text = buffered.text.slice(end + 2);
        if (block.startsWith(':')) {
          buffered.comments += 1;
          continue;
        }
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
        throw new Error('The feed ended.');
      }
      buffered.text += chunk.value;
    }
  }
  /** The next `count` events, as `seq@org` strings, so a mismatch shows exactly what arrived. */
  async function take(count: number): Promise<string[]> {
    const taken: string[] = [];
    for (let n = 0; n < count; n += 1) {
      const frame = await next();
      expect(frame.id).toBe(String(frame.data.seq));
      taken.push(`${frame.id}@${frame.data.org_id}`);
    }
    return taken;
  }
  return {
    response,
    take,
    next,
    comments: () => buffered.comments,
    close: () => {
      controller.abort();
    },
  };
}

describe('the live feed against real Postgres', { timeout: 60_000 }, () => {
  it('shows each organization only its own events, over one listening connection, and resumes', async () => {
    const alice = await aSignedUpPerson(identityStore());
    const bob = await aSignedUpPerson(identityStore());
    const at = (orgId: OrgId, ...seqs: number[]) => seqs.map((seq) => `${String(seq)}@${orgId}`);

    const aliceFeed = await openFeed(alice.orgId, alice.cookie, { after: '0' });
    const aliceLive = await openFeed(alice.orgId, alice.cookie);
    const bobFeed = await openFeed(bob.orgId, bob.cookie, { after: '0' });
    expect(aliceFeed.response.status).toBe(200);
    // Sign-up wrote seq 1 and 2; the live feed started after them.
    expect(await aliceFeed.take(2)).toEqual(at(alice.orgId, 1, 2));
    expect(await bobFeed.take(2)).toEqual(at(bob.orgId, 1, 2));

    await append(alice.orgId, 3);
    await append(bob.orgId, 2);
    expect(await aliceFeed.take(3)).toEqual(at(alice.orgId, 3, 4, 5));
    expect(await aliceLive.take(3)).toEqual(at(alice.orgId, 3, 4, 5));
    expect(await bobFeed.take(2)).toEqual(at(bob.orgId, 3, 4));

    // Three clients, one listening connection.
    expect(await listeningConnections(1)).toBe(1);

    // A notification is only a hint: one naming Bob's organization sends Alice nothing, and
    // sends Bob nothing he already has.
    await superuser.query('SELECT pg_notify($1, $2)', [outboxChannel, bob.orgId]);
    await append(alice.orgId);
    await append(bob.orgId);
    expect(await aliceFeed.take(1)).toEqual(at(alice.orgId, 6));
    expect(await bobFeed.take(1)).toEqual(at(bob.orgId, 5));

    // A reconnect resumes after Last-Event-ID, which wins over the original ?after.
    aliceFeed.close();
    await append(alice.orgId, 2);
    const resumed = await openFeed(alice.orgId, alice.cookie, { after: '0', lastEventId: '6' });
    expect(await resumed.take(2)).toEqual(at(alice.orgId, 7, 8));
    await append(alice.orgId);
    expect(await resumed.take(1)).toEqual(at(alice.orgId, 9));
    expect(await aliceLive.take(4)).toEqual(at(alice.orgId, 6, 7, 8, 9));
  });

  it('refuses a person who is not a member of the organization', async () => {
    const alice = await aSignedUpPerson(identityStore());
    const bob = await aSignedUpPerson(identityStore());
    const feed = await openFeed(alice.orgId, bob.cookie);
    expect(feed.response.status).toBe(403);
  });

  it('ends an idle stream within a heartbeat once its session is revoked', async () => {
    const alice = await aSignedUpPerson(identityStore());
    const feed = await openFeed(alice.orgId, alice.cookie);
    expect(feed.response.status).toBe(200);

    await identityStore().revokeSession(
      Buffer.from(alice.cookie, 'base64url'),
      Date.now(),
      AbortSignal.timeout(10_000),
    );
    // Nothing is written to the organization, so only a heartbeat can notice.
    await expect(feed.next()).rejects.toThrow('The feed ended.');
    expect(feed.comments()).toBeGreaterThanOrEqual(1);
  });

  it('ends a removed person’s stream before it sends the event of the removal', async () => {
    const alice = await aSignedUpPerson(identityStore());
    const feed = await openFeed(alice.orgId, alice.cookie);
    expect(feed.response.status).toBe(200);
    const [member] = await createMemberReader({ pool: app }).members(
      alice.orgId,
      { afterId: undefined, limit: 1 },
      AbortSignal.timeout(10_000),
    );
    if (member === undefined) {
      throw new Error('Expected the person who signed up.');
    }
    // Through the store alone: whether the last admin may go is the use case's to decide.
    await withOrgTransaction(
      app,
      alice.orgId,
      (transaction) =>
        memberStoreIn(transaction, eventStore).remove(
          {
            ...{ type: 'MemberRemoved', version: 1, occurredAtEpochMs: Date.now() },
            payload: { orgId: alice.orgId, userId: member.id, removedBy: member.id },
          },
          [],
          traceId,
        ),
      { signal: AbortSignal.timeout(10_000) },
    );
    await expect(feed.next()).rejects.toThrow('The feed ended.');
  });

  it('prints the query plan of the read the feed runs', async () => {
    const busy = await aSignedUpPerson(identityStore());
    const other = await aSignedUpPerson(identityStore());
    await appendInOneTransaction(busy.orgId, 2_000);
    await appendInOneTransaction(other.orgId, 2_000);
    await superuser.query('ANALYZE events');

    const plan = await explainReadEvents(app, { orgId: busy.orgId, afterSeq: 1_900, limit: 100 });
    process.stdout.write(
      `\n--- EXPLAIN (ANALYZE, BUFFERS) of readEvents, as crewboard_app, after seq 1900, limit 100 ---\n${plan}\n---\n`,
    );
    expect(plan).toContain('Execution Time');
  });
});

async function appendInOneTransaction(orgId: OrgId, count: number): Promise<void> {
  await withOrgTransaction(
    app,
    orgId,
    async (transaction) => {
      for (let n = 0; n < count; n += 1) {
        const appended = await eventStore.append(transaction, {
          type: 'example.recorded',
          version: 1,
          actor: { kind: 'system', component: 'test' },
          traceId,
          payload: { n },
        });
        if (!appended.ok) {
          throw new Error(appended.error.message);
        }
      }
    },
    { signal: AbortSignal.timeout(60_000), statementTimeoutMs: 10_000 },
  );
}
