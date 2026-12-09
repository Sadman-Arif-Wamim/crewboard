import { RunId, UserId, type OrgId, type Principal } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createEventStore } from '../events/event-store.ts';
import { testCatalogue } from '../test-support/catalogue.ts';
import { anOrganization } from '../test-support/seed.ts';
import {
  startMigratedPostgres,
  startupTimeoutMs,
  type TestPostgres,
} from '../test-support/postgres.ts';
import { queryRunnerOf, type OrgTransaction } from '../transaction.ts';
import {
  createIdempotentWrites,
  deleteExpiredIdempotencyRecords,
  type IdempotentWrites,
} from './idempotent-writes.ts';
import {
  idempotencyKeyLifetimeMs,
  requestFingerprint,
  type IdempotentRequest,
  type RecordedResponse,
  type ReplayableHeaders,
} from './records.ts';

const clock = createManualClock({ startEpochMs: 1_796_000_000_000 });
const ids = createSeededIdGenerator(clock, createSeededRandom(18));
const events = createEventStore({ clock, ids, catalogue: testCatalogue });

let postgres: TestPostgres;
let writes: IdempotentWrites;

beforeAll(async () => {
  postgres = await startMigratedPostgres();
  writes = createIdempotentWrites({ pool: postgres.app, clock });
}, startupTimeoutMs);

afterAll(async () => {
  await postgres.stop();
});

const options = (): { signal: AbortSignal } => ({ signal: AbortSignal.timeout(10_000) });

const aUserPrincipal = (): Principal => ({ kind: 'user', userId: UserId.generate(ids) });
const anAgentPrincipal = (): Principal => ({ kind: 'agent', runId: RunId.generate(ids) });

function aRequest(
  orgId: OrgId,
  principal: Principal,
  key: string,
  body: unknown = { title: 'Example ticket' },
): IdempotentRequest {
  const fingerprint = requestFingerprint({ method: 'POST', path: '/tickets', body });
  if (!fingerprint.ok) {
    throw new Error(fingerprint.error.message);
  }
  return { scope: { orgId, principal }, key, fingerprint: fingerprint.value };
}

/** A real write: appends one event, then answers like a create endpoint. */
async function appendAnEvent(transaction: OrgTransaction): Promise<RecordedResponse> {
  const appended = await events.append(transaction, {
    type: 'example.recorded',
    version: 1,
    actor: { kind: 'system', component: 'test' },
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    payload: {},
  });
  if (!appended.ok) {
    throw new Error(appended.error.message);
  }
  return {
    status: 201,
    headers: { location: `/events/${appended.value.id}` },
    body: { seq: appended.value.seq },
  };
}

async function eventCount(orgId: OrgId): Promise<number> {
  const result = await postgres.owner.query<{ count: string }>(
    'SELECT count(*) FROM events WHERE org_id = $1',
    [orgId],
  );
  return Number(result.rows[0]?.count);
}

async function recordCount(orgId: OrgId): Promise<number> {
  const result = await postgres.owner.query<{ count: string }>(
    'SELECT count(*) FROM idempotency_records WHERE org_id = $1',
    [orgId],
  );
  return Number(result.rows[0]?.count);
}

/** A promise and the function that settles it, so a test decides when work finishes. */
function aBarrier(): { readonly reached: Promise<void>; readonly release: () => void } {
  let release = (): void => undefined;
  const reached = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { reached, release };
}

describe('an idempotent write', () => {
  it('runs once and stores its response with the write', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const request = aRequest(orgId, aUserPrincipal(), 'example-key-1');

    const outcome = await writes.run(request, appendAnEvent, options());

    expect(outcome).toMatchObject({
      kind: 'completed',
      response: { status: 201, body: { seq: 1 } },
    });
    expect(await eventCount(orgId)).toBe(1);
    expect(await recordCount(orgId)).toBe(1);
  });

  it('replays the stored response, headers included, for the same request', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const request = aRequest(orgId, aUserPrincipal(), 'example-key-2');
    const first = await writes.run(request, appendAnEvent, options());

    const second = await writes.run(request, appendAnEvent, options());

    expect(first.kind).toBe('completed');
    expect(second).toEqual({
      kind: 'replayed',
      response: first.kind === 'completed' ? first.response : undefined,
    });
    expect(second).toMatchObject({
      response: { headers: { location: expect.stringMatching(/^\/events\//) as unknown } },
    });
    expect(await eventCount(orgId)).toBe(1);
  });

  it('refuses the same key for a different request, writing nothing', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const principal = aUserPrincipal();
    await writes.run(aRequest(orgId, principal, 'example-key-3'), appendAnEvent, options());

    const outcome = await writes.run(
      aRequest(orgId, principal, 'example-key-3', { title: 'Another ticket' }),
      appendAnEvent,
      options(),
    );

    expect(outcome).toEqual({ kind: 'key-reused' });
    expect(await eventCount(orgId)).toBe(1);
  });

  it('answers a repeat that arrives while the first request runs with in-flight', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const request = aRequest(orgId, aUserPrincipal(), 'example-key-4');
    const started = aBarrier();
    const finish = aBarrier();

    const first = writes.run(
      request,
      async (transaction) => {
        started.release();
        await finish.reached;
        return appendAnEvent(transaction);
      },
      options(),
    );
    await started.reached;
    const second = await writes.run(request, appendAnEvent, options());
    finish.release();

    expect(second).toEqual({ kind: 'in-flight' });
    expect(await first).toMatchObject({ kind: 'completed' });
    expect(await eventCount(orgId)).toBe(1);
    expect(await writes.run(request, appendAnEvent, options())).toMatchObject({ kind: 'replayed' });
  });

  it('stores nothing when the write fails, so a retry runs it', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const request = aRequest(orgId, aUserPrincipal(), 'example-key-5');

    await expect(
      writes.run(
        request,
        async (transaction) => {
          await appendAnEvent(transaction);
          throw new Error('example failure after the write');
        },
        options(),
      ),
    ).rejects.toThrow('example failure after the write');
    expect(await eventCount(orgId)).toBe(0);
    expect(await recordCount(orgId)).toBe(0);

    expect(await writes.run(request, appendAnEvent, options())).toMatchObject({
      kind: 'completed',
    });
    expect(await eventCount(orgId)).toBe(1);
  });

  it('keeps two principals of one organization that choose the same key apart', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const firstAgent = anAgentPrincipal();
    const secondAgent = anAgentPrincipal();

    const first = await writes.run(
      aRequest(orgId, firstAgent, 'shared-key', { title: 'First' }),
      appendAnEvent,
      options(),
    );
    const second = await writes.run(
      aRequest(orgId, secondAgent, 'shared-key', { title: 'Second' }),
      appendAnEvent,
      options(),
    );

    expect(first).toMatchObject({ kind: 'completed', response: { body: { seq: 1 } } });
    expect(second).toMatchObject({ kind: 'completed', response: { body: { seq: 2 } } });
    expect(await eventCount(orgId)).toBe(2);
  });

  it('keeps a user and an agent with the same key and the same request apart', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const user = aUserPrincipal();
    const agent = anAgentPrincipal();

    await writes.run(aRequest(orgId, user, 'same-key'), appendAnEvent, options());
    const agentOutcome = await writes.run(
      aRequest(orgId, agent, 'same-key'),
      appendAnEvent,
      options(),
    );

    expect(agentOutcome).toMatchObject({ kind: 'completed', response: { body: { seq: 2 } } });
  });

  it('keeps the same principal and key in two organizations apart', async () => {
    const orgA = await anOrganization(postgres.owner, ids);
    const orgB = await anOrganization(postgres.owner, ids);
    const principal = aUserPrincipal();

    await writes.run(aRequest(orgA, principal, 'org-key'), appendAnEvent, options());
    const inB = await writes.run(aRequest(orgB, principal, 'org-key'), appendAnEvent, options());

    expect(inB).toMatchObject({ kind: 'completed' });
  });

  it('runs a key again once its record has expired', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const request = aRequest(orgId, aUserPrincipal(), 'example-key-6');
    await writes.run(request, appendAnEvent, options());

    clock.advanceMs(idempotencyKeyLifetimeMs);
    const outcome = await writes.run(request, appendAnEvent, options());

    expect(outcome).toMatchObject({ kind: 'completed', response: { body: { seq: 2 } } });
    expect(await recordCount(orgId)).toBe(1);
  });

  it('stores only allowlisted response headers', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const request = aRequest(orgId, aUserPrincipal(), 'example-key-7');
    // Safe: a route that broke the type must still not get other headers stored.
    const headers = { location: '/tickets/1', 'set-cookie': 'example=1' } as ReplayableHeaders;

    await writes.run(
      request,
      () => Promise.resolve({ status: 201, headers, body: null }),
      options(),
    );

    const stored = await postgres.owner.query<{ response_headers: unknown }>(
      'SELECT response_headers FROM idempotency_records WHERE org_id = $1',
      [orgId],
    );
    expect(stored.rows).toEqual([{ response_headers: { location: '/tickets/1' } }]);
  });

  it('is refused by the table when a header outside the allowlist is stored directly', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const insert = postgres.owner.query(
      `INSERT INTO idempotency_records (
         org_id, principal_kind, principal_id, key, request_fingerprint,
         response_status, response_headers, created_at, expires_at
       )
       VALUES ($1, 'user', $2, 'k', $3, 201, '{"set-cookie": "example=1"}', now(), now() + interval '1 day')`,
      [orgId, ids.next(), Buffer.alloc(32)],
    );
    await expect(insert).rejects.toMatchObject({ code: '23514' });
  });

  it('stores a response without a body', async () => {
    const orgId = await anOrganization(postgres.owner, ids);
    const request = aRequest(orgId, aUserPrincipal(), 'example-key-8');
    const noContent = (): Promise<RecordedResponse> =>
      Promise.resolve({ status: 204, headers: {}, body: null });

    await writes.run(request, noContent, options());

    expect(await writes.run(request, noContent, options())).toEqual({
      kind: 'replayed',
      response: { status: 204, headers: {}, body: null },
    });
  });
});

// The cleanup deletes across organizations, so each test here works in its own window of expiry
// times, far in the past and below every other record in this file, and removes its own rows
// afterwards. Neither its cut-off nor its leftovers can then reach another test's rows.
describe('the cleanup of expired records', () => {
  const organizations: OrgId[] = [];

  async function anOrganizationOfThisTest(): Promise<OrgId> {
    const orgId = await anOrganization(postgres.owner, ids);
    organizations.push(orgId);
    return orgId;
  }

  afterEach(async () => {
    await postgres.owner.query('DELETE FROM idempotency_records WHERE org_id = ANY($1)', [
      organizations.splice(0),
    ]);
  });

  async function aRecordExpiringAt(orgId: OrgId, key: string, expiresAtMs: number): Promise<void> {
    await postgres.owner.query(
      `INSERT INTO idempotency_records (
         org_id, principal_kind, principal_id, key, request_fingerprint,
         response_status, created_at, expires_at
       )
       VALUES ($1, 'user', $2, $3, $4, 204, $5, $6)`,
      [
        orgId,
        ids.next(),
        key,
        Buffer.alloc(32),
        new Date(expiresAtMs - idempotencyKeyLifetimeMs),
        new Date(expiresAtMs),
      ],
    );
  }

  async function keysLeft(orgIds: readonly OrgId[]): Promise<string[]> {
    const result = await postgres.owner.query<{ key: string }>(
      'SELECT key FROM idempotency_records WHERE org_id = ANY($1) ORDER BY key',
      [orgIds],
    );
    return result.rows.map((row) => row.key);
  }

  it('removes expired records of every organization and keeps the rest', async () => {
    const orgA = await anOrganizationOfThisTest();
    const orgB = await anOrganizationOfThisTest();
    const cutOffMs = 200_000_000_000;
    await aRecordExpiringAt(orgA, 'a-expired', cutOffMs - 1);
    await aRecordExpiringAt(orgB, 'b-expired', cutOffMs);
    await aRecordExpiringAt(orgA, 'a-live', cutOffMs + 1);
    await aRecordExpiringAt(orgB, 'b-live', cutOffMs + 1);

    const deleted = await deleteExpiredIdempotencyRecords(postgres.app, {
      expiredBeforeMs: cutOffMs,
      maxRows: 100,
      signal: AbortSignal.timeout(10_000),
    });

    expect(deleted).toBe(2);
    expect(await keysLeft([orgA, orgB])).toEqual(['a-live', 'b-live']);
  });

  it('removes at most one batch per call', async () => {
    const orgId = await anOrganizationOfThisTest();
    const expiresAtMs = 100_000_000_000;
    for (const key of ['first', 'second', 'third']) {
      await aRecordExpiringAt(orgId, key, expiresAtMs);
    }
    // Just after these records expire, and below the other test's window.
    const cutOffMs = expiresAtMs + 1;
    const once = (): Promise<number> =>
      deleteExpiredIdempotencyRecords(postgres.app, {
        expiredBeforeMs: cutOffMs,
        maxRows: 2,
        signal: AbortSignal.timeout(10_000),
      });

    expect(await once()).toBe(2);
    expect(await once()).toBe(1);
    expect(await once()).toBe(0);
  });
});

describe('the cleanup function', () => {
  const functionName = 'public.crewboard_delete_expired_idempotency_records';

  /** Runs `work` as the owner in a transaction that is always rolled back. */
  async function inRolledBackTransaction(
    work: (query: (text: string) => Promise<unknown>) => Promise<void>,
  ): Promise<void> {
    const client = await postgres.owner.connect();
    try {
      await client.query('BEGIN');
      await work((text) => client.query(text));
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }

  it('cannot be run by a role it was not granted to', async () => {
    await inRolledBackTransaction(async (query) => {
      await query('CREATE ROLE example_other_role NOLOGIN');
      await query('SET LOCAL ROLE example_other_role');
      await expect(query(`SELECT ${functionName}(now(), 10)`)).rejects.toMatchObject({
        code: '42501',
      });
    });
  });

  it('is not executable by PUBLIC, only by crewboard_app', async () => {
    const grantees = await postgres.owner.query<{ grantee: string }>(
      `SELECT coalesce(r.rolname, 'PUBLIC') AS grantee
       FROM pg_proc p
       CROSS JOIN LATERAL aclexplode(p.proacl) AS acl
       LEFT JOIN pg_roles r ON r.oid = acl.grantee
       WHERE p.oid = '${functionName}(timestamptz, integer)'::regprocedure
         AND acl.privilege_type = 'EXECUTE' AND acl.grantee <> p.proowner
       ORDER BY grantee`,
    );
    expect(grantees.rows).toEqual([{ grantee: 'crewboard_app' }]);
  });

  it('pins its search_path and runs as its owner', async () => {
    const definition = await postgres.owner.query<{ security_definer: boolean; config: string[] }>(
      `SELECT prosecdef AS security_definer, proconfig AS config
       FROM pg_proc WHERE oid = '${functionName}(timestamptz, integer)'::regprocedure`,
    );
    expect(definition.rows).toEqual([
      { security_definer: true, config: ['search_path=pg_catalog, pg_temp'] },
    ]);
  });

  it('refuses to run when its owner is subject to row-level security', async () => {
    await inRolledBackTransaction(async (query) => {
      await query('CREATE ROLE example_plain_owner NOLOGIN NOSUPERUSER NOBYPASSRLS');
      await query(
        `ALTER FUNCTION ${functionName}(timestamptz, integer) OWNER TO example_plain_owner`,
      );
      await query('SET LOCAL ROLE crewboard_app');
      await expect(query(`SELECT ${functionName}(now(), 10)`)).rejects.toThrow(
        'must be owned by a role that bypasses row-level security',
      );
    });
  });

  it('refuses a batch size outside 1 to 10000', async () => {
    await expect(
      deleteExpiredIdempotencyRecords(postgres.app, {
        expiredBeforeMs: 0,
        maxRows: 0,
        signal: AbortSignal.timeout(10_000),
      }),
    ).rejects.toThrow('batch size');
  });
});

describe('row-level security on idempotency records', () => {
  it("never shows a transaction another organization's records", async () => {
    const orgA = await anOrganization(postgres.owner, ids);
    const orgB = await anOrganization(postgres.owner, ids);
    const principal = aUserPrincipal();
    await writes.run(aRequest(orgA, principal, 'visible-key'), appendAnEvent, options());

    const seen = await writes.run(
      aRequest(orgB, principal, 'probe'),
      async (transaction) => {
        const rows = await queryRunnerOf(transaction).query(
          'SELECT key FROM idempotency_records WHERE key = $1',
          ['visible-key'],
        );
        return { status: 200, headers: {}, body: { seen: rows.rows.length } };
      },
      options(),
    );

    expect(seen).toMatchObject({ response: { body: { seen: 0 } } });
  });
});
