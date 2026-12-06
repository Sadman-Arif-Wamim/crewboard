import type { Clock } from '@crewboard/kernel';
import { checkStorableJson } from '../events/json.ts';
import { queryOnce, type Pingable } from '../pool.ts';
import { booleanField, bytesField, integerField, jsonField } from '../rows.ts';
import {
  queryRunnerOf,
  withOrgTransaction,
  type OrgTransaction,
  type QueryRunner,
  type TransactionPool,
} from '../transaction.ts';
import {
  decideRepeat,
  idempotencyKeyLifetimeMs,
  lockNameOf,
  parseStoredHeaders,
  pickReplayableHeaders,
  principalColumns,
  type IdempotentRequest,
  type IdempotentWriteOutcome,
  type RecordedResponse,
} from './records.ts';

/** Runs writes at most once per scope and key (ADRs 0014 and 0018). */
export interface IdempotentWrites {
  /**
   * Runs `work` in a transaction acting for the request's organization, unless its key already
   * has a record or is held by a request still running. The response `work` returns is stored
   * in the same transaction, so the write and its record commit together or not at all. If
   * `work` throws, nothing is stored and the key stays free for a retry.
   */
  run(
    request: IdempotentRequest,
    work: (transaction: OrgTransaction) => Promise<RecordedResponse>,
    options: { readonly signal: AbortSignal },
  ): Promise<IdempotentWriteOutcome>;
}

export interface IdempotentWritesDeps {
  readonly pool: TransactionPool;
  /** Decides when records expire, and which have. */
  readonly clock: Clock;
}

const lockSql = 'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked';

const findSql = `
  SELECT request_fingerprint, response_status, response_headers, response_body
  FROM idempotency_records
  WHERE org_id = $1 AND principal_kind = $2 AND principal_id = $3 AND key = $4
    AND expires_at > $5`;

// An expired record that the cleanup has not removed yet is replaced; a live one never is, and
// the advisory lock means no other request can have inserted one since findSql ran.
const recordSql = `
  INSERT INTO idempotency_records (
    org_id, principal_kind, principal_id, key, request_fingerprint,
    response_status, response_headers, response_body, created_at, expires_at
  )
  VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)
  ON CONFLICT (org_id, principal_kind, principal_id, key) DO UPDATE SET
    request_fingerprint = EXCLUDED.request_fingerprint,
    response_status = EXCLUDED.response_status,
    response_headers = EXCLUDED.response_headers,
    response_body = EXCLUDED.response_body,
    created_at = EXCLUDED.created_at,
    expires_at = EXCLUDED.expires_at
  WHERE idempotency_records.expires_at <= EXCLUDED.created_at
  RETURNING true AS recorded`;

function storedResponse(row: unknown): RecordedResponse {
  const body = jsonField(row, 'response_body');
  const checked = body === null ? null : checkStorableJson(body);
  if (checked !== null && !checked.ok) {
    throw new Error(
      `Stored response_body is not JSON: ${checked.error.path} ${checked.error.reason}.`,
    );
  }
  return {
    status: integerField(row, 'response_status'),
    headers: parseStoredHeaders(jsonField(row, 'response_headers')),
    body: checked === null ? null : checked.value,
  };
}

/** A response `work` returned that cannot be stored is a bug in the route, not a client error. */
function checkedResponse(response: RecordedResponse): RecordedResponse {
  if (!Number.isInteger(response.status) || response.status < 200 || response.status > 599) {
    throw new RangeError(`Cannot store a response with status ${String(response.status)}.`);
  }
  if (response.body !== null) {
    const body = checkStorableJson(response.body);
    if (!body.ok) {
      throw new TypeError(
        `Cannot store the response body: ${body.error.path} ${body.error.reason}.`,
      );
    }
  }
  return { ...response, headers: pickReplayableHeaders(response.headers) };
}

async function claim(
  runner: QueryRunner,
  request: IdempotentRequest,
  nowMs: number,
): Promise<
  | Extract<IdempotentWriteOutcome, { readonly kind: 'replayed' | 'key-reused' | 'in-flight' }>
  | 'new'
> {
  const lock = await runner.query(lockSql, [lockNameOf(request.scope, request.key)]);
  if (!booleanField(lock.rows[0], 'locked')) {
    return { kind: 'in-flight' };
  }
  const principal = principalColumns(request.scope.principal);
  const found = await runner.query(findSql, [
    request.scope.orgId,
    principal.kind,
    principal.id,
    request.key,
    new Date(nowMs),
  ]);
  const row = found.rows[0];
  if (row === undefined) {
    return 'new';
  }
  return decideRepeat(
    { fingerprint: bytesField(row, 'request_fingerprint'), response: storedResponse(row) },
    request.fingerprint,
  );
}

async function record(
  runner: QueryRunner,
  request: IdempotentRequest,
  response: RecordedResponse,
  nowMs: number,
): Promise<void> {
  const principal = principalColumns(request.scope.principal);
  const recorded = await runner.query(recordSql, [
    request.scope.orgId,
    principal.kind,
    principal.id,
    request.key,
    request.fingerprint,
    response.status,
    JSON.stringify(response.headers),
    response.body === null ? null : JSON.stringify(response.body),
    new Date(nowMs),
    new Date(nowMs + idempotencyKeyLifetimeMs),
  ]);
  if (recorded.rows.length !== 1) {
    throw new Error('A live idempotency record appeared while its key was locked.');
  }
}

/** Creates the Postgres implementation of `IdempotentWrites`. */
export function createIdempotentWrites(deps: IdempotentWritesDeps): IdempotentWrites {
  return {
    run: (request, work, options) =>
      withOrgTransaction(
        deps.pool,
        request.scope.orgId,
        async (transaction): Promise<IdempotentWriteOutcome> => {
          const runner = queryRunnerOf(transaction);
          const nowMs = deps.clock.nowEpochMs();
          const claimed = await claim(runner, request, nowMs);
          if (claimed !== 'new') {
            return claimed;
          }
          const response = checkedResponse(await work(transaction));
          await record(runner, request, response, nowMs);
          return { kind: 'completed', response };
        },
        options,
      ),
  };
}

/**
 * Deletes up to `maxRows` records of every organization that expired at or before
 * `expiredBeforeMs`, and returns how many it deleted. Runs as crewboard_app through a function
 * that bypasses row-level security for this one statement (ADR 0018).
 */
export async function deleteExpiredIdempotencyRecords(
  pool: Pingable,
  options: {
    readonly expiredBeforeMs: number;
    readonly maxRows: number;
    readonly signal: AbortSignal;
  },
): Promise<number> {
  const result = await queryOnce(
    pool,
    'SELECT public.crewboard_delete_expired_idempotency_records($1, $2) AS deleted',
    options.signal,
    [new Date(options.expiredBeforeMs), options.maxRows],
  );
  const rows =
    typeof result === 'object' && result !== null && 'rows' in result ? result.rows : undefined;
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error('Expected the cleanup function to return exactly one row.');
  }
  return integerField(rows[0], 'deleted');
}
