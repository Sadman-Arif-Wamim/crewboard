import { checkNewEvent, upcastEvent, type EventCatalogue } from '@crewboard/domain';
import {
  assertNever,
  EventId,
  err,
  ok,
  RunId,
  RunnerId,
  UserId,
  type Clock,
  type DomainError,
  type IdGenerator,
  type Result,
} from '@crewboard/kernel';
import { bytesField, dateField, integerField, jsonField, stringField } from '../rows.ts';
import { queryRunnerOf, type OrgTransaction, type QueryRunner } from '../transaction.ts';
import { emptyChain, eventHash, type ChainPosition, type HashedEnvelope } from './hash-chain.ts';
import { checkStorableJson, type JsonValue } from './json.ts';

/** Who caused an event. Events name people by ID only, never by name or email (ADR 0009). */
export type EventActor =
  | { readonly kind: 'user'; readonly userId: UserId }
  /** A part of crewboard acting on its own, such as `scheduler`. */
  | { readonly kind: 'system'; readonly component: string }
  /** A paired runner, writing with its credential. */
  | { readonly kind: 'runner'; readonly runnerId: RunnerId }
  /** The agent of one run, calling the board's tools with its capability token. */
  | { readonly kind: 'agent'; readonly runId: RunId };

/** An event to append. The store assigns its ID, sequence number, time and hashes. */
export interface NewEvent {
  /** A type in the store's catalogue: lowercase words joined by dots or underscores. */
  readonly type: string;
  /** The latest version of `type` in the catalogue; writers never write an older one. */
  readonly version: number;
  readonly actor: EventActor;
  /** The W3C trace ID of the request or job that caused the event: 32 lowercase hex digits. */
  readonly traceId: string;
  /** Valid for that version's schema: IDs and facts, never personal data (ADR 0009). */
  readonly payload: JsonValue;
}

/** An event the store refused to append; nothing was written. */
export interface InvalidEvent extends DomainError<'InvalidEvent'> {
  /** The offending field, such as `type` or `payload.items[2]`. */
  readonly path: string;
  readonly reason: string;
}

/** Where an appended event landed. */
export interface AppendedEvent {
  readonly id: EventId;
  readonly seq: number;
  /** ISO 8601 in UTC with milliseconds. */
  readonly occurredAt: string;
  readonly hash: Uint8Array;
}

/** A stored event as `readEvents` returns it: upcast to the latest version of its type. */
export interface ReadEvent {
  readonly id: EventId;
  readonly seq: number;
  readonly type: string;
  /** Always the latest version of `type`, whatever version was stored. */
  readonly version: number;
  /** ISO 8601 in UTC with milliseconds. */
  readonly occurredAt: string;
  readonly actor: EventActor;
  readonly traceId: string;
  /** The payload after upcasting, valid for the latest version's schema. */
  readonly payload: unknown;
}

/**
 * A stored event for people to look at, who can do without one. `isUnknown` is set when a newer
 * release wrote a type or version this one does not know: its version is then the stored one, and
 * its payload, which nothing here can check, is left out (ADR 0059).
 */
export interface ReadEventOrUnknown extends ReadEvent {
  readonly isUnknown?: true;
}

export interface ReadEventsOptions {
  /** Returns events after this sequence number; 0 reads from the start. */
  readonly afterSeq: number;
  /**
   * The most events to return. Defaults to the store's `maxReadBatch`, and a larger value is
   * clamped to it, so no call reads an unbounded batch.
   */
  readonly limit?: number;
}

/** The only way to append and read events (architecture rule 3). */
export interface EventStore {
  /**
   * Appends an event and its outbox row inside `transaction`, as the next link of the
   * organization's hash chain. Appends for one organization wait for each other on its head row
   * until the transaction ends, so keep the transaction short.
   */
  append(
    transaction: OrgTransaction,
    event: NewEvent,
  ): Promise<Result<AppendedEvent, InvalidEvent>>;
  /**
   * Reads the organization's events after `afterSeq`, in sequence order, each upcast to the
   * latest version of its type. Stored rows are never changed. Throws if a stored event cannot
   * be upcast, such as one written by a newer release: that is a fault, not an outcome.
   */
  readEvents(
    transaction: OrgTransaction,
    options: ReadEventsOptions,
  ): Promise<readonly ReadEvent[]>;
  /**
   * `readEvents` for the live feed, which must not stop at an event of a newer release: one of an
   * unknown type or version comes back marked, without its payload. Whoever acts on events, as the
   * worker does, uses `readEvents`, and stops there.
   */
  readEventsPastUnknown(
    transaction: OrgTransaction,
    options: ReadEventsOptions,
  ): Promise<readonly ReadEventOrUnknown[]>;
  /** The sequence number of the organization's latest event, or 0 if it has none yet. */
  lastSeq(transaction: OrgTransaction): Promise<number>;
  /** The W3C traceparent of the active span, if it belongs to the trace `traceId`; else null. */
  traceparentFor(traceId: string): string | null;
}

/** The default largest batch `readEvents` returns. */
export const defaultMaxReadBatch = 1_000;

export interface EventStoreDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Every event type the store accepts, with its schemas and upcasters (ADR 0010). */
  readonly catalogue: EventCatalogue;
  /** The largest batch `readEvents` returns. Defaults to `defaultMaxReadBatch`. */
  readonly maxReadBatch?: number;
  /** The W3C traceparent of the active span, if any. Left out, no trace context is stored. */
  readonly traceparent?: () => string | undefined;
}

const typePattern = /^[a-z][a-z0-9]*(?:[._][a-z0-9]+)*$/;
const maxTypeLength = 100;
const maxVersion = 2 ** 31 - 1;
const traceIdPattern = /^[0-9a-f]{32}$/;
const invalidTraceId = '0'.repeat(32);
const componentPattern = /^[a-z][a-z0-9-]{0,63}$/;

function invalid(path: string, reason: string): InvalidEvent {
  return {
    code: 'InvalidEvent',
    message: `Cannot append the event: ${path} ${reason}.`,
    path,
    reason,
  };
}

function actorJson(actor: EventActor): JsonValue {
  switch (actor.kind) {
    case 'user':
      return { kind: 'user', user_id: actor.userId };
    case 'system':
      return { kind: 'system', component: actor.component };
    case 'runner':
      return { kind: 'runner', runner_id: actor.runnerId };
    case 'agent':
      return { kind: 'agent', run_id: actor.runId };
    default:
      return assertNever(actor);
  }
}

interface CheckedEvent {
  readonly actor: JsonValue;
  readonly payload: JsonValue;
}

function checkEvent(
  catalogue: EventCatalogue,
  event: NewEvent,
): Result<CheckedEvent, InvalidEvent> {
  if (event.type.length > maxTypeLength || !typePattern.test(event.type)) {
    return err(
      invalid(
        'type',
        `must be at most ${String(maxTypeLength)} lowercase words joined by dots or underscores`,
      ),
    );
  }
  if (!Number.isInteger(event.version) || event.version < 1 || event.version > maxVersion) {
    return err(invalid('version', 'must be a positive 32-bit integer'));
  }
  if (!traceIdPattern.test(event.traceId) || event.traceId === invalidTraceId) {
    return err(invalid('traceId', 'must be 32 lowercase hex digits, not all zero'));
  }
  if (event.actor.kind === 'system' && !componentPattern.test(event.actor.component)) {
    return err(invalid('actor.component', 'must be a lowercase name of at most 64 characters'));
  }
  const payload = checkStorableJson(event.payload, 'payload');
  if (!payload.ok) {
    return err(invalid(payload.error.path, payload.error.reason));
  }
  const catalogued = checkNewEvent(catalogue, event);
  if (!catalogued.ok) {
    const failure = catalogued.error;
    switch (failure.code) {
      case 'UnknownEventType':
        return err(invalid('type', 'is not in the event catalogue'));
      case 'EventVersionNotLatest':
        return err(
          invalid('version', `must be the latest version, ${String(failure.latestVersion)}`),
        );
      case 'InvalidEventPayload':
        return err(invalid(failure.path, failure.reason));
      default:
        return assertNever(failure);
    }
  }
  return ok({ actor: actorJson(event.actor), payload: payload.value });
}

function storedActor(row: unknown): EventActor {
  const actor = jsonField(row, 'actor');
  if (typeof actor === 'object' && actor !== null && 'kind' in actor) {
    if (actor.kind === 'user' && 'user_id' in actor) {
      const userId = UserId.parse(actor.user_id);
      if (userId.ok) {
        return { kind: 'user', userId: userId.value };
      }
    }
    if (actor.kind === 'system' && 'component' in actor && typeof actor.component === 'string') {
      return { kind: 'system', component: actor.component };
    }
    if (actor.kind === 'runner' && 'runner_id' in actor) {
      const runnerId = RunnerId.parse(actor.runner_id);
      if (runnerId.ok) {
        return { kind: 'runner', runnerId: runnerId.value };
      }
    }
    if (actor.kind === 'agent' && 'run_id' in actor) {
      const runId = RunId.parse(actor.run_id);
      if (runId.ok) {
        return { kind: 'agent', runId: runId.value };
      }
    }
  }
  throw new Error('Stored actor is neither a user, a system component, a runner nor an agent.');
}

/**
 * For this package's readers for people: like `readEvent`, but an event of an unknown type or
 * version is marked instead of refused. Any other fault in a stored event still throws.
 */
export function readEventOrUnknown(catalogue: EventCatalogue, row: unknown): ReadEventOrUnknown {
  return readStoredEvent(catalogue, row, 'mark unknown');
}

/** For this package's readers: a stored event row, upcast to the latest version of its type. */
export function readEvent(catalogue: EventCatalogue, row: unknown): ReadEvent {
  return readStoredEvent(catalogue, row, 'refuse unknown');
}

function readStoredEvent(
  catalogue: EventCatalogue,
  row: unknown,
  unknown: 'mark unknown' | 'refuse unknown',
): ReadEventOrUnknown {
  const seq = integerField(row, 'seq');
  const id = EventId.parse(stringField(row, 'id'));
  if (!id.ok) {
    throw new Error(`Stored event ${String(seq)} has an invalid ID.`);
  }
  const stored = {
    type: stringField(row, 'type'),
    version: integerField(row, 'version'),
    payload: jsonField(row, 'payload'),
  };
  const envelope = {
    id: id.value,
    seq,
    occurredAt: dateField(row, 'occurred_at').toISOString(),
    actor: storedActor(row),
    traceId: stringField(row, 'trace_id'),
  };
  const upcast = upcastEvent(catalogue, stored);
  if (upcast.ok) {
    return { ...envelope, ...upcast.value };
  }
  if (unknown === 'mark unknown' && upcast.error.code !== 'InvalidEventPayload') {
    return { ...envelope, ...stored, payload: {}, isUnknown: true };
  }
  throw new Error(`Cannot read stored event ${String(seq)}: ${upcast.error.message}`);
}

function checkPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`Expected ${name} to be a positive integer, got ${String(value)}.`);
  }
}

async function lockHead(runner: QueryRunner, transaction: OrgTransaction): Promise<ChainPosition> {
  const select = 'SELECT last_seq, last_hash FROM org_event_heads WHERE org_id = $1 FOR UPDATE';
  const existing = await runner.query(select, [transaction.orgId]);
  if (existing.rows.length === 0) {
    // The organization's first event. Concurrent first appends all try this insert; the losers
    // wait for the winner to commit, do nothing, and then queue on the row lock below.
    await runner.query(
      'INSERT INTO org_event_heads (org_id, last_seq, last_hash) VALUES ($1, 0, $2) ON CONFLICT (org_id) DO NOTHING',
      [transaction.orgId, Buffer.from(emptyChain.hash)],
    );
  }
  const locked =
    existing.rows.length === 0 ? await runner.query(select, [transaction.orgId]) : existing;
  const row = locked.rows[0];
  if (locked.rows.length !== 1 || row === undefined) {
    throw new Error('Expected exactly one event head row for the organization.');
  }
  return { seq: integerField(row, 'last_seq'), hash: bytesField(row, 'last_hash') };
}

// One statement, so the event, its outbox row and the new head are written together.
const appendSql = `
WITH inserted AS (
  INSERT INTO events (id, org_id, seq, type, version, occurred_at, actor, trace_id, payload, prev_hash, hash)
  VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::jsonb, $8, $9::jsonb, $10, $11)
  RETURNING id, org_id
), queued AS (
  INSERT INTO outbox (event_id, org_id, traceparent) SELECT id, org_id, $12 FROM inserted
)
UPDATE org_event_heads SET last_seq = $3, last_hash = $11
WHERE org_id = $2
RETURNING last_seq`;

/** For this package's tests too, which print its query plan. */
export const readSql = `
SELECT id, seq, type, version, occurred_at, actor, trace_id, payload
FROM events
WHERE org_id = $1 AND seq > $2
ORDER BY seq
LIMIT $3`;

/** Creates the Postgres event store. IDs and times come from the given ports. */
export function createEventStore(deps: EventStoreDeps): EventStore {
  const maxReadBatch = deps.maxReadBatch ?? defaultMaxReadBatch;
  checkPositiveInteger('maxReadBatch', maxReadBatch);
  const traceparentFor = (traceId: string): string | null => {
    const traceparent = deps.traceparent?.();
    return traceparent?.split('-')[1] === traceId ? traceparent : null;
  };
  const readRows = async (transaction: OrgTransaction, options: ReadEventsOptions) => {
    if (!Number.isInteger(options.afterSeq) || options.afterSeq < 0) {
      throw new RangeError(
        `Expected afterSeq to be a non-negative integer, got ${String(options.afterSeq)}.`,
      );
    }
    const limit = options.limit ?? maxReadBatch;
    checkPositiveInteger('limit', limit);
    const found = await queryRunnerOf(transaction).query(readSql, [
      transaction.orgId,
      options.afterSeq,
      Math.min(limit, maxReadBatch),
    ]);
    return found.rows;
  };
  return {
    traceparentFor,
    append: async (transaction, event) => {
      const checked = checkEvent(deps.catalogue, event);
      if (!checked.ok) {
        return checked;
      }
      const runner = queryRunnerOf(transaction);
      const head = await lockHead(runner, transaction);

      const id = EventId.generate(deps.ids);
      const seq = head.seq + 1;
      const occurredAt = new Date(deps.clock.nowEpochMs()).toISOString();
      const envelope: HashedEnvelope = {
        id,
        org_id: transaction.orgId,
        seq,
        type: event.type,
        version: event.version,
        occurred_at: occurredAt,
        actor: checked.value.actor,
        trace_id: event.traceId,
        payload: checked.value.payload,
      };
      const hash = eventHash(head.hash, envelope);

      const written = await runner.query(appendSql, [
        id,
        transaction.orgId,
        seq,
        event.type,
        event.version,
        occurredAt,
        // Serialized here: pg would turn a top-level array into a Postgres array literal.
        JSON.stringify(envelope.actor),
        event.traceId,
        JSON.stringify(envelope.payload),
        Buffer.from(head.hash),
        Buffer.from(hash),
        traceparentFor(event.traceId),
      ]);
      if (written.rows.length !== 1) {
        throw new Error('Expected the append to move the event head exactly once.');
      }
      return ok({ id, seq, occurredAt, hash });
    },

    readEvents: async (transaction, options) =>
      (await readRows(transaction, options)).map((row) => readEvent(deps.catalogue, row)),

    readEventsPastUnknown: async (transaction, options) =>
      (await readRows(transaction, options)).map((row) => readEventOrUnknown(deps.catalogue, row)),

    lastSeq: async (transaction) => {
      const head = await queryRunnerOf(transaction).query(
        'SELECT last_seq FROM org_event_heads WHERE org_id = $1',
        [transaction.orgId],
      );
      const row = head.rows[0];
      return row === undefined ? 0 : integerField(row, 'last_seq');
    },
  };
}
