import { err, ok, type DomainError, type Result } from '@crewboard/kernel';
import type { z } from 'zod';

/** The event's type is not in the catalogue. */
export interface UnknownEventType extends DomainError<'UnknownEventType'> {
  readonly type: string;
}

/** A writer used a version other than the latest; writers always write the latest (ADR 0010). */
export interface EventVersionNotLatest extends DomainError<'EventVersionNotLatest'> {
  readonly type: string;
  readonly version: number;
  readonly latestVersion: number;
}

/** A stored event has a version this code does not know, such as one written by a newer release. */
export interface UnknownEventVersion extends DomainError<'UnknownEventVersion'> {
  readonly type: string;
  readonly version: number;
}

/** The payload does not match its version's schema. */
export interface InvalidEventPayload extends DomainError<'InvalidEventPayload'> {
  /** The offending field, such as `payload.org_id`. */
  readonly path: string;
  readonly reason: string;
}

/**
 * Every version of one event type, from 1 to `latestVersion`. Built with `eventType` and `next`,
 * so each version after the first always has the upcaster that produces it.
 */
export interface EventType<Latest> {
  readonly latestVersion: number;
  /** Parses a payload of the latest version, the only one a writer may write. */
  checkLatest(payload: unknown): Result<Latest, InvalidEventPayload>;
  /**
   * Parses a stored payload with the schema of its `version`, from 1 to `latestVersion`, then
   * runs the upcasters after it in order.
   */
  readVersion(version: number, payload: unknown): Result<Latest, InvalidEventPayload>;
  /** Adds the next version and the pure function that turns the current latest into it. */
  next<Next>(schema: z.ZodType<Next>, upcast: (payload: Latest) => Next): EventType<Next>;
}

/** Every event type crewboard can store, keyed by its stored name, such as `member.added`. */
export type EventCatalogue = Readonly<Record<string, EventType<unknown>>>;

/** An event's type, version and payload, as written, as stored or after upcasting. */
export interface VersionedEvent {
  readonly type: string;
  readonly version: number;
  readonly payload: unknown;
}

function pathOf(path: readonly PropertyKey[]): string {
  return path
    .map((key) => (typeof key === 'number' ? `[${String(key)}]` : `.${String(key)}`))
    .reduce((joined, part) => joined + part, 'payload');
}

function parsePayload<T>(schema: z.ZodType<T>, payload: unknown): Result<T, InvalidEventPayload> {
  const parsed = schema.safeParse(payload);
  if (parsed.success) {
    return ok(parsed.data);
  }
  const issue = parsed.error.issues[0];
  const path = pathOf(issue?.path ?? []);
  const reason = issue?.message ?? 'is invalid';
  return err({
    code: 'InvalidEventPayload',
    message: `The event payload is invalid at ${path}: ${reason}.`,
    path,
    reason,
  });
}

function versionsUpTo<Latest>(
  latestVersion: number,
  latestSchema: z.ZodType<Latest>,
  readOlder: (version: number, payload: unknown) => Result<Latest, InvalidEventPayload>,
): EventType<Latest> {
  const self: EventType<Latest> = {
    latestVersion,
    checkLatest: (payload) => parsePayload(latestSchema, payload),
    readVersion: (version, payload) =>
      version === latestVersion ? parsePayload(latestSchema, payload) : readOlder(version, payload),
    next: (schema, upcast) =>
      versionsUpTo(latestVersion + 1, schema, (version, payload) => {
        const previous = self.readVersion(version, payload);
        return previous.ok ? ok(upcast(previous.value)) : previous;
      }),
  };
  return self;
}

/** Starts an event type at version 1. Add later versions with `next`. */
export function eventType<Payload>(schema: z.ZodType<Payload>): EventType<Payload> {
  return versionsUpTo(1, schema, (_version, payload) => parsePayload(schema, payload));
}

function lookUp(
  catalogue: EventCatalogue,
  type: string,
): Result<EventType<unknown>, UnknownEventType> {
  // hasOwn, so inherited names such as `constructor` are never taken for event types.
  const found = Object.hasOwn(catalogue, type) ? catalogue[type] : undefined;
  return found === undefined
    ? err({ code: 'UnknownEventType', message: `Unknown event type ${type}.`, type })
    : ok(found);
}

/**
 * Checks an event before it is appended: its type is in the catalogue, its version is the latest
 * and its payload matches that version's schema.
 */
export function checkNewEvent(
  catalogue: EventCatalogue,
  event: VersionedEvent,
): Result<undefined, UnknownEventType | EventVersionNotLatest | InvalidEventPayload> {
  const found = lookUp(catalogue, event.type);
  if (!found.ok) {
    return found;
  }
  const { latestVersion } = found.value;
  if (event.version !== latestVersion) {
    return err({
      code: 'EventVersionNotLatest',
      message: `Event ${event.type} must be written at version ${String(latestVersion)}, not ${String(event.version)}.`,
      type: event.type,
      version: event.version,
      latestVersion,
    });
  }
  const payload = found.value.checkLatest(event.payload);
  return payload.ok ? ok(undefined) : payload;
}

/**
 * Turns a stored event into the latest version of its type. Pure: it reads the stored payload
 * and never changes it, so the stored bytes, and the hash chain over them, stay as written.
 */
export function upcastEvent(
  catalogue: EventCatalogue,
  stored: VersionedEvent,
): Result<VersionedEvent, UnknownEventType | UnknownEventVersion | InvalidEventPayload> {
  const found = lookUp(catalogue, stored.type);
  if (!found.ok) {
    return found;
  }
  const { latestVersion } = found.value;
  if (!Number.isInteger(stored.version) || stored.version < 1 || stored.version > latestVersion) {
    return err({
      code: 'UnknownEventVersion',
      message: `Event ${stored.type} has no version ${String(stored.version)}.`,
      type: stored.type,
      version: stored.version,
    });
  }
  const payload = found.value.readVersion(stored.version, stored.payload);
  return payload.ok
    ? ok({ type: stored.type, version: latestVersion, payload: payload.value })
    : payload;
}
