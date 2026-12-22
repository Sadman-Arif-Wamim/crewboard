// What a runner forwards of its agent's session while it works on a job (P1-25): coalesced
// entries, never one per streamed chunk, within limits that keep a chatty or hostile agent from
// filling the database. Progress is not part of the hash-chained event log.
import { err, ok, type DomainError, type Result } from '@crewboard/kernel';
import { z } from 'zod';
import { utf8Bytes } from './utf8.ts';

/** The longest text one entry holds, in UTF-8 bytes. A longer message starts a new entry. */
export const maxProgressTextBytes = 8 * 1024;
export const maxProgressEntriesPerBatch = 100;
/** The most one batch may hold, counting each entry's JSON in UTF-8 bytes. */
export const maxProgressBatchBytes = 64 * 1024;
export const maxProgressEntriesPerJob = 2_000;
export const maxProgressBytesPerJob = 2 * 1024 * 1024;
export const maxProgressTitleLength = 512;
export const maxPlanEntries = 50;
export const maxPlanEntryLength = 1_000;

/** ACP's kinds of tool call. */
export const progressToolKinds = [
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
] as const;
/** Why the runner refused what an agent asked for (ADR 0044). */
export const permissionRefusalReasons = [
  /** A path leads outside the workspace, or the request names none. */
  'outside_workspace',
  /** A path is under .git, or leads nowhere that can be checked. */
  'path_not_allowed',
  'file_changes_not_allowed',
  'commands_not_allowed',
  'network_not_allowed',
  /** The request does not say what kind of thing it asks for, or names a kind nobody may do. */
  'unknown_kind',
  /** The agent offered no option that allows it once. */
  'no_allow_once',
] as const;
export type PermissionRefusalReason = (typeof permissionRefusalReasons)[number];

export const progressToolStatuses = ['pending', 'in_progress', 'completed', 'failed'] as const;

const text = z
  .string()
  .min(1)
  .refine((value) => utf8Bytes(value) <= maxProgressTextBytes, {
    error: `must be at most ${String(maxProgressTextBytes)} bytes`,
  });

const progressEntrySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('message'), text }),
  z.strictObject({ kind: z.literal('thought'), text }),
  z.strictObject({
    kind: z.literal('tool_call'),
    /** The agent's ID for the call, unique within its session. */
    id: z.string().min(1).max(128),
    title: z.string().max(maxProgressTitleLength),
    tool: z.enum(progressToolKinds),
    status: z.enum(progressToolStatuses),
  }),
  // What the runner answered when the agent asked for something: the runner's words, but the title
  // is the agent's.
  z.strictObject({
    kind: z.literal('permission'),
    title: z.string().max(maxProgressTitleLength),
    tool: z.enum(progressToolKinds),
    decision: z.enum(['allowed', 'refused']),
    /** Null when it was allowed. */
    reason: z.enum(permissionRefusalReasons).nullable(),
  }),
  z.strictObject({
    kind: z.literal('plan'),
    entries: z
      .array(
        z.strictObject({
          content: z.string().max(maxPlanEntryLength),
          status: z.enum(['pending', 'in_progress', 'completed']),
          priority: z.enum(['high', 'medium', 'low']),
        }),
      )
      .max(maxPlanEntries),
  }),
]);

/** One coalesced piece of an agent's session. */
export type ProgressEntry = z.infer<typeof progressEntrySchema>;

/**
 * The schema of one entry, for the API's request body. A function, not the schema itself: the
 * server derives its error mapping from the domain's exports, and a schema's methods would
 * confuse that.
 */
export function progressEntryJsonSchema(): typeof progressEntrySchema {
  return progressEntrySchema;
}

/** A batch that breaks the per-entry or per-batch limits; `message` says which. */
export type InvalidProgress = DomainError<'InvalidProgress'>;

/** The job holds as much progress as it may; later batches are refused. */
export type ProgressLimitReached = DomainError<'ProgressLimitReached'>;

/** What one entry costs against the limits: its JSON in UTF-8 bytes. */
export function progressEntryBytes(entry: ProgressEntry): number {
  return utf8Bytes(JSON.stringify(entry));
}

/** Parses a batch of entries, refusing one that is empty or over a limit. */
export function parseProgressBatch(
  input: unknown,
): Result<readonly ProgressEntry[], InvalidProgress> {
  const parsed = z
    .array(progressEntrySchema)
    .min(1)
    .max(maxProgressEntriesPerBatch)
    .safeParse(input);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    const where = issue === undefined ? 'entries' : ['entries', ...issue.path].join('.');
    return err({ code: 'InvalidProgress', message: `${where} ${issue?.message ?? 'is invalid'}` });
  }
  const bytes = parsed.data.reduce((sum, entry) => sum + progressEntryBytes(entry), 0);
  if (bytes > maxProgressBatchBytes) {
    return err({
      code: 'InvalidProgress',
      message: `A batch must be at most ${String(maxProgressBatchBytes)} bytes.`,
    });
  }
  return ok(parsed.data);
}

/** How much progress a job holds. */
export interface ProgressTotals {
  readonly entries: number;
  readonly bytes: number;
}

/** The job's totals once `batch` is stored, or a refusal if that would pass a per-job limit. */
export function admitProgress(
  stored: ProgressTotals,
  batch: readonly ProgressEntry[],
): Result<ProgressTotals, ProgressLimitReached> {
  const entries = stored.entries + batch.length;
  const bytes = stored.bytes + batch.reduce((sum, entry) => sum + progressEntryBytes(entry), 0);
  if (entries > maxProgressEntriesPerJob || bytes > maxProgressBytesPerJob) {
    return err({
      code: 'ProgressLimitReached',
      message: `A job holds at most ${String(maxProgressEntriesPerJob)} progress entries and ${String(maxProgressBytesPerJob)} bytes of them.`,
    });
  }
  return ok({ entries, bytes });
}
