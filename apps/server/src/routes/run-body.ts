import type { ProgressRecord, RunJob, RunSnapshot } from '@crewboard/app';
import {
  progressEntryJsonSchema,
  runFailureReasons,
  runLimitsJson,
  type SetupRun,
  type StageJobResult,
  type TestRun,
} from '@crewboard/domain';
import { assertNever, type RunnerId } from '@crewboard/kernel';
import { z } from 'zod';
import { traceUrlOf } from '../config.ts';
import { runLimitsSchema } from './run-limits-body.ts';
import { runUsageBody, runUsageSchema } from './run-usage-body.ts';

const time = (what: string) => z.string().describe(`${what}. UTC, ISO 8601.`);
const iso = (epochMs: number) => new Date(epochMs).toISOString();

const leasedAt = time(
  'When the job’s current or last lease was granted; null for a job claimed before this was recorded',
).nullable();

const progressPrunedAt = time(
  'When the job’s session entries were deleted to limit storage; null while they are kept',
).nullable();

const engine = z
  .string()
  .nullable()
  .describe(
    'The engine its runner runs it with, by name; null for a job claimed before this was recorded, or never claimed.',
  );

const contractVersion = z
  .number()
  .int()
  .nullable()
  .describe(
    'The version of its role’s contract it ran with (ADR 0044); null for a job claimed before this was recorded, or never claimed.',
  );

const permissions = z
  .object({ allowed: z.number().int(), refused: z.number().int() })
  .nullable()
  .describe(
    'How many of the agent’s requests its runner allowed and refused, whether or not its progress still holds them; null when no agent ran, or for a job completed before this was counted.',
  );

const limits = runLimitsSchema
  .nullable()
  .describe('What its agent may use (ADR 0049); null for a job claimed before this was recorded.');

const testRun = z
  .object({
    status: z.enum(['passed', 'failed', 'timed_out']),
    exit_code: z.number().int().nullable().describe('Null unless the command exited and failed.'),
    duration_ms: z.number().int(),
    output_tail: z
      .string()
      .describe('The last part of the output. Untrusted: show it only as text.'),
  })
  .nullable();

const setupRun = z
  .object({
    status: z.enum(['passed', 'failed', 'timed_out']),
    exit_code: z.number().int().nullable().describe('Null unless the command exited and failed.'),
    duration_ms: z.number().int(),
    output_tail: z
      .string()
      .describe(
        'The last part of its output; empty when it passed. Untrusted: show it only as text.',
      ),
    refused_addresses: z
      .array(z.string())
      .describe(
        'The addresses it tried to reach that the runner does not list, each once; empty when it passed. Untrusted: show them only as text.',
      ),
  })
  .nullable();

const base = {
  id: z.string(),
  stage: z.string().describe('The stage’s name in the pipeline file, or `plan` for a planner.'),
  attempt: z.number().int().describe('1 for the stage’s first attempt.'),
  queued_at: time('When it was queued'),
  trace_url: z
    .string()
    .nullable()
    .describe(
      'Where the trace of the decision that queued it can be opened; null when no trace viewer is configured or the job is older than its trace.',
    ),
};

/** A job of a run in exactly one state; each carries only the fields valid in it. */
export const runJobSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('queued'),
      ...base,
      waiting_for: z
        .array(z.string())
        .nullable()
        .describe(
          'The engines that may run it, when no paired runner has any of them; null when one does.',
        ),
    })
    .describe('Waiting for a runner.'),
  z
    .object({
      status: z.literal('leased'),
      ...base,
      runner: z
        .object({
          id: z.string(),
          name: z
            .string()
            .describe('The runner’s own name for itself. Untrusted: show it only as text.'),
        })
        .describe('The runner holding the lease.'),
      engine,
      contract_version: contractVersion,
      limits,
      leased_at: leasedAt,
      lease_expires_at: time('When the lease runs out unless the runner renews it'),
    })
    .describe('A runner holds its lease and is working on it.'),
  z
    .object({
      status: z.literal('completed'),
      ...base,
      engine,
      contract_version: contractVersion,
      outcome: z.enum(['succeeded', 'failed']),
      failure: z
        .object({
          reason: z.enum(runFailureReasons),
          message: z
            .string()
            .describe('For people. It may quote an agent. Untrusted: show it only as text.'),
        })
        .nullable()
        .describe('Why it failed; null when it succeeded.'),
      permissions,
      limits,
      usage: runUsageSchema,
      setup: setupRun.describe(
        'The last setup it made, before the agent or before the tests (ADR 0054); null when it made none.',
      ),
      test: testRun.describe('The stage’s tests; null when none ran.'),
      first_test: testRun.describe(
        'The tests’ first run, when they failed on work that they had passed on before and were run once more; `test` is then the second run (ADR 0050).',
      ),
      leased_at: leasedAt,
      completed_at: time('When its runner finished it'),
      progress_pruned_at: progressPrunedAt,
    })
    .describe('Its runner finished it.'),
  z
    .object({
      status: z.literal('abandoned'),
      ...base,
      engine,
      contract_version: contractVersion,
      reason: z.enum(['lease_expired', 'superseded']),
      limits,
      leased_at: leasedAt,
      abandoned_at: time('When it was abandoned'),
      progress_pruned_at: progressPrunedAt,
    })
    .describe('It ended without a result.'),
]);

export const runSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  subject: z
    .discriminatedUnion('kind', [
      z.object({
        kind: z.literal('ticket'),
        ticket_id: z.string(),
        ticket_key: z.string().describe('What people call the ticket, such as DEMO-12.'),
        ticket_title: z.string().describe('Untrusted: shown only as text.'),
      }),
      z.object({ kind: z.literal('brief'), brief_id: z.string() }),
    ])
    .describe('Whom the run works for: a ticket’s stage, or a brief’s planner.'),
  jobs: z.array(runJobSchema).describe('Its jobs in the order they were queued; never empty.'),
});

export const progressRecordSchema = z.object({
  seq: z.number().int().describe('1 for the job’s first entry, numbered without gaps.'),
  recorded_at: time('When the server stored it'),
  entry: progressEntryJsonSchema().describe(
    'Written by an agent. Untrusted: show it only as text.',
  ),
});

export const progressPageSchema = z.object({
  items: z.array(progressRecordSchema).describe('In seq order.'),
  last_seq: z
    .number()
    .int()
    .describe(
      'The seq of the page’s last entry, or `after` when the page is empty: pass it as the next `after`.',
    ),
  job_ended: z
    .boolean()
    .describe('The job has ended, so once a page is empty, no entry will follow.'),
});

/** The name of a runner holding a lease: read in the same snapshot, from a row never deleted. */
function runnerNameOf(snapshot: RunSnapshot, runnerId: RunnerId): string {
  const name = snapshot.runnerNames.get(runnerId);
  if (name === undefined) {
    throw new Error('The runner holding a run’s lease was not read with it.');
  }
  return name;
}

function testRunBody(test: TestRun | null | undefined): z.infer<typeof testRun> {
  return test === null || test === undefined || test.status === 'not_configured'
    ? null
    : {
        status: test.status,
        exit_code: test.status === 'failed' ? test.exitCode : null,
        duration_ms: test.durationMs,
        output_tail: test.outputTail,
      };
}

function setupRunBody(setup: SetupRun | undefined): z.infer<typeof setupRun> {
  return setup === undefined
    ? null
    : {
        status: setup.status,
        exit_code: setup.status === 'failed' ? setup.exitCode : null,
        duration_ms: setup.durationMs,
        output_tail: setup.status === 'passed' ? '' : setup.outputTail,
        refused_addresses: setup.status === 'passed' ? [] : [...setup.refusedAddresses],
      };
}

/** What the run came to; each null for a job completed before results were stored. */
function resultBody(result: StageJobResult | null) {
  return {
    failure:
      result?.outcome === 'failed' ? { reason: result.reason, message: result.message } : null,
    permissions: result?.permissions ?? null,
    usage: runUsageBody(result?.usage),
    setup: setupRunBody(result?.setup),
    test: testRunBody(result?.test),
    first_test: testRunBody(result?.firstTest),
  };
}

function runJobBody(
  { job, leasedAtEpochMs, progressPrunedAtEpochMs, traceId, waitingFor, ...row }: RunJob,
  snapshot: RunSnapshot,
  traceUrlTemplate: string | undefined,
): z.infer<typeof runJobSchema> {
  const common = {
    id: job.id,
    stage: job.stage,
    attempt: job.attempt,
    queued_at: iso(job.queuedAtEpochMs),
    trace_url: traceUrlOf(traceUrlTemplate, traceId),
  };
  const limits = row.limits === null ? null : runLimitsJson(row.limits);
  const leased_at = leasedAtEpochMs === null ? null : iso(leasedAtEpochMs);
  const progress_pruned_at = progressPrunedAtEpochMs === null ? null : iso(progressPrunedAtEpochMs);
  switch (job.status) {
    case 'queued':
      return {
        status: job.status,
        ...common,
        waiting_for: waitingFor === null ? null : [...waitingFor],
      };
    case 'leased':
      return {
        status: job.status,
        ...common,
        runner: { id: job.lease.holder, name: runnerNameOf(snapshot, job.lease.holder) },
        engine: job.engine,
        contract_version: job.contractVersion,
        limits,
        leased_at,
        lease_expires_at: iso(job.lease.expiresAtEpochMs),
      };
    case 'completed':
      return {
        status: job.status,
        ...common,
        engine: job.engine,
        contract_version: job.contractVersion,
        outcome: job.outcome,
        ...resultBody(job.result),
        limits,
        leased_at,
        completed_at: iso(job.completedAtEpochMs),
        progress_pruned_at,
      };
    case 'abandoned':
      return {
        status: job.status,
        ...common,
        engine: job.engine,
        contract_version: job.contractVersion,
        reason: job.reason,
        limits,
        leased_at,
        abandoned_at: iso(job.abandonedAtEpochMs),
        progress_pruned_at,
      };
    default:
      return assertNever(job);
  }
}

/** Whom the run works for. A ticket is never deleted, so its name was read with the run. */
function subjectBody({ subject, ticket }: RunSnapshot): z.infer<typeof runSchema>['subject'] {
  if (subject.kind === 'brief') {
    return { kind: 'brief', brief_id: subject.briefId };
  }
  if (ticket === undefined) {
    throw new Error('A run’s ticket was not read with it.');
  }
  return {
    kind: 'ticket',
    ticket_id: subject.ticketId,
    ticket_key: ticket.key,
    ticket_title: ticket.title,
  };
}

export function runBody(
  snapshot: RunSnapshot,
  traceUrlTemplate: string | undefined,
): z.infer<typeof runSchema> {
  return {
    id: snapshot.runId,
    project_id: snapshot.projectId,
    subject: subjectBody(snapshot),
    jobs: snapshot.jobs.map((job) => runJobBody(job, snapshot, traceUrlTemplate)),
  };
}

/** One entry as the API sends it, in the stream and in a page of a job's progress. */
export function progressRecordBody(record: ProgressRecord) {
  return {
    seq: record.seq,
    recorded_at: new Date(record.recordedAtEpochMs).toISOString(),
    entry: record.entry,
  };
}
