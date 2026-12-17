// The pure rules of idempotent writes (ADRs 0014 and 0018): what is fingerprinted, which response
// headers are stored, and what a repeated key gets. idempotent-writes.ts performs the I/O.
import { createHash } from 'node:crypto';
import {
  assertNever,
  err,
  ok,
  type DomainError,
  type OrgId,
  type Principal,
  type Result,
} from '@crewboard/kernel';
import {
  canonicalJson,
  checkStorableJson,
  type JsonValue,
  type UnstorableJson,
} from '../events/json.ts';

/** How long a key is remembered: 24 hours, as ADR 0014 sets. */
export const idempotencyKeyLifetimeMs = 24 * 60 * 60 * 1_000;

/**
 * The response headers stored with a record and sent again on a replay, so a replayed `201`
 * carries the same `Location`. No other header is ever stored. Adding one here also needs a
 * migration that widens the `response_headers` check on `idempotency_records`.
 */
export const replayableHeaders = ['location', 'crewboard-event-seq'] as const;

export type ReplayableHeader = (typeof replayableHeaders)[number];

/** The allowlisted headers of a response, by lowercase name. */
export type ReplayableHeaders = { readonly [Name in ReplayableHeader]?: string };

/** A response as stored with its key, and as replayed. */
export interface RecordedResponse {
  readonly status: number;
  readonly headers: ReplayableHeaders;
  /** `null` for a response without a body, such as `204`. */
  readonly body: JsonValue | null;
}

/** Who a key belongs to. Two callers that choose the same key never see each other's records. */
export interface IdempotencyScope {
  readonly orgId: OrgId;
  readonly principal: Principal;
}

/** A write request as idempotency sees it. */
export interface IdempotentRequest {
  readonly scope: IdempotencyScope;
  /** The `Idempotency-Key` value, already parsed: 1 to 255 printable ASCII characters. */
  readonly key: string;
  /** From `requestFingerprint`: 32 bytes. */
  readonly fingerprint: Uint8Array;
}

/** What happened to an idempotent write. */
export type IdempotentWriteOutcome =
  /** The key was new: the write ran and its response was stored with it. */
  | { readonly kind: 'completed'; readonly response: RecordedResponse }
  /** The same request was already completed: its stored response, and nothing was written. */
  | { readonly kind: 'replayed'; readonly response: RecordedResponse }
  /** The key was already used for a different request. Nothing was written. */
  | { readonly kind: 'key-reused' }
  /** A request with the same key is still running. Nothing was written. */
  | { readonly kind: 'in-flight' };

/** A request body that cannot be fingerprinted. */
export type UnfingerprintableBody = DomainError<'UnfingerprintableBody'>;

/**
 * SHA-256 over the method, the path with its query, and the RFC 8785 canonical body, so the
 * same JSON sent with keys in another order or other whitespace is the same request. A request
 * without a body fingerprints as a `null` body.
 */
export function requestFingerprint(request: {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
}): Result<Uint8Array, UnfingerprintableBody> {
  const body = checkStorableJson(request.body ?? null, '$body');
  if (!body.ok) {
    return err(unfingerprintable(body.error));
  }
  const canonical = canonicalJson({
    method: request.method.toUpperCase(),
    path: request.path,
    body: body.value,
  });
  return ok(new Uint8Array(createHash('sha256').update(canonical, 'utf8').digest()));
}

function unfingerprintable(problem: UnstorableJson): UnfingerprintableBody {
  return {
    code: 'UnfingerprintableBody',
    message: `The request body cannot be fingerprinted: ${problem.path} ${problem.reason}.`,
  };
}

/** The columns that store a principal. */
export function principalColumns(principal: Principal): {
  readonly kind: string;
  readonly id: string;
} {
  switch (principal.kind) {
    case 'user':
      return { kind: 'user', id: principal.userId };
    case 'agent':
      return { kind: 'agent', id: principal.runId };
    case 'runner':
      return { kind: 'runner', id: principal.runnerId };
    default:
      return assertNever(principal);
  }
}

/**
 * The name whose advisory lock a request holds while it runs. The organization and principal
 * are fixed-length UUIDs and the kind holds no `/`, so the key, last, cannot make two different
 * scopes give the same name.
 */
export function lockNameOf(scope: IdempotencyScope, key: string): string {
  const principal = principalColumns(scope.principal);
  return `${scope.orgId}/${principal.kind}/${principal.id}/${key}`;
}

/** Only the allowlisted headers, whatever the caller passed. */
export function pickReplayableHeaders(headers: ReplayableHeaders): ReplayableHeaders {
  const picked: { [Name in ReplayableHeader]?: string } = {};
  for (const name of replayableHeaders) {
    const value = headers[name];
    if (value !== undefined) {
      picked[name] = value;
    }
  }
  return picked;
}

/** Reads stored headers back; anything outside the allowlist means the row was tampered with. */
export function parseStoredHeaders(stored: unknown): ReplayableHeaders {
  if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) {
    throw new Error('Expected response_headers to be a JSON object.');
  }
  const headers: { [Name in ReplayableHeader]?: string } = {};
  for (const [name, value] of Object.entries(stored)) {
    const header = replayableHeaders.find((allowed) => allowed === name);
    if (header === undefined || typeof value !== 'string') {
      throw new Error('Expected response_headers to hold only allowlisted string headers.');
    }
    headers[header] = value;
  }
  return headers;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

/** What a request gets when its key already has a record that has not expired. */
export function decideRepeat(
  stored: { readonly fingerprint: Uint8Array; readonly response: RecordedResponse },
  fingerprint: Uint8Array,
): Extract<IdempotentWriteOutcome, { readonly kind: 'replayed' | 'key-reused' }> {
  return sameBytes(stored.fingerprint, fingerprint)
    ? { kind: 'replayed', response: stored.response }
    : { kind: 'key-reused' };
}
