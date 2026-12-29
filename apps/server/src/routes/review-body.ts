// What the review routes answer (ADR 0036). A review's comment, a run's summary and test output
// and every diff are untrusted text: the API carries them as JSON strings, and the board shows
// them only as text.
import type { ReviewedRun, ReviewSnapshot } from '@crewboard/app';
import type { Review, TestRun, TicketKey } from '@crewboard/domain';
import { assertNever } from '@crewboard/kernel';
import { z } from 'zod';
import type { DiffFileStat } from '../repositories/diff-parse.ts';
import type { RunDiff } from '../repositories/run-diffs.ts';

const time = (what: string) => z.string().describe(`${what}. UTC, ISO 8601.`);
const iso = (epochMs: number) => new Date(epochMs).toISOString();

const decisionSchema = z
  .object({
    kind: z.enum(['approved', 'changes_requested']),
    comment: z
      .string()
      .nullable()
      .describe('What the person asked to change; null for an approval. Untrusted text.'),
    decided_by: z.string().describe('The person who decided, by user ID.'),
    decided_at: time('When they decided'),
  })
  .describe('A person’s decision on exactly the review’s commit.');

export const reviewSchema = z
  .object({
    id: z.string(),
    ticket_id: z.string(),
    ticket_key: z.string().describe('What people call the ticket, such as DEMO-12.'),
    stage: z.string().describe('The pipeline stage that waits for the decision.'),
    status: z
      .enum(['open', 'decided', 'closed'])
      .describe('Open until a person decides; closed when the ticket left review without one.'),
    run_id: z.string().nullable().describe('The run whose branch holds the commit.'),
    commit: z.string().describe('The work under review. Decide on exactly this commit.'),
    base_commit: z.string().describe('Where the work left main: the diff runs from here.'),
    opened_at: time('When the pipeline began to wait'),
    decision: decisionSchema.nullable(),
    closed_at: time('When the review closed without a decision').nullable(),
  })
  .describe('One time a ticket’s pipeline waited for a person.');

const testSchema = z
  .object({
    status: z.enum(['passed', 'failed', 'timed_out', 'not_configured']),
    exit_code: z.number().int().nullable(),
    duration_ms: z.number().int().nullable(),
    output_tail: z.string().nullable().describe('The end of what the test printed. Untrusted.'),
  })
  .describe('The stage’s test command, as the runner reported it.');

const runSchema = z.object({
  job_id: z.string(),
  run_id: z.string(),
  stage: z.string(),
  summary: z.string().nullable().describe('What the agent said it did. Untrusted text.'),
  test: testSchema.nullable(),
});

export const reviewSnapshotSchema = z
  .object({
    review: reviewSchema,
    author: runSchema.nullable().describe('The run that made the commit; null if none did.'),
    checks: z.array(runSchema).describe('The runs that checked exactly this commit.'),
  })
  .describe('A ticket’s latest review, with the runs that made and checked its work.');

const fileSchema = z.object({
  path: z.string().describe('Untrusted text.'),
  previous_path: z.string().nullable().describe('Its path before a rename; untrusted text.'),
  added: z.number().int().nullable().describe('Null for a binary file.'),
  removed: z.number().int().nullable().describe('Null for a binary file.'),
  patch: z
    .string()
    .nullable()
    .describe('Git’s patch for the file, from its `diff --git` line on; null when too large.'),
});

export const reviewDiffSchema = z
  .object({
    review_id: z.string(),
    commit: z.string().describe('The commit the diff shows. Send it back with a decision.'),
    base_commit: z.string(),
    complete: z
      .boolean()
      .describe('False when the change is larger than the server shows: no patches, then.'),
    files: z.array(fileSchema),
  })
  .describe('What the reviewed commit changed since its base. Show it only as text.');

function testBody(test: TestRun | null): z.input<typeof testSchema> | null {
  if (test === null) {
    return null;
  }
  switch (test.status) {
    case 'not_configured':
      return { status: test.status, exit_code: null, duration_ms: null, output_tail: null };
    case 'failed':
      return {
        ...{ status: test.status, exit_code: test.exitCode },
        ...{ duration_ms: test.durationMs, output_tail: test.outputTail },
      };
    case 'passed':
    case 'timed_out':
      return {
        ...{ status: test.status, exit_code: null },
        ...{ duration_ms: test.durationMs, output_tail: test.outputTail },
      };
    default:
      return assertNever(test);
  }
}

function runBody(run: ReviewedRun): z.input<typeof runSchema> {
  return {
    ...{ job_id: run.jobId, run_id: run.runId, stage: run.stage },
    ...{ summary: run.summary, test: testBody(run.test) },
  };
}

export function reviewBody(review: Review, ticketKey: TicketKey): z.input<typeof reviewSchema> {
  const base = {
    ...{ id: review.id, ticket_id: review.ticketId, ticket_key: ticketKey },
    ...{ stage: review.stage, status: review.status },
    ...{ run_id: review.runId, commit: review.commit, base_commit: review.baseCommit },
    opened_at: iso(review.openedAtEpochMs),
  };
  switch (review.status) {
    case 'open':
      return { ...base, decision: null, closed_at: null };
    case 'closed':
      return { ...base, decision: null, closed_at: iso(review.closedAtEpochMs) };
    case 'decided': {
      const { decision } = review;
      return {
        ...base,
        decision: {
          kind: decision.kind,
          comment: decision.kind === 'changes_requested' ? decision.comment : null,
          decided_by: decision.decidedBy,
          decided_at: iso(decision.decidedAtEpochMs),
        },
        closed_at: null,
      };
    }
    default:
      return assertNever(review);
  }
}

export function reviewSnapshotBody(snapshot: ReviewSnapshot): z.input<typeof reviewSnapshotSchema> {
  return {
    review: reviewBody(snapshot.review, snapshot.ticketKey),
    author: snapshot.author === null ? null : runBody(snapshot.author),
    checks: snapshot.checks.map(runBody),
  };
}

function fileBody(file: DiffFileStat, patch: string | null): z.input<typeof fileSchema> {
  return {
    ...{ path: file.path, previous_path: file.previousPath },
    ...{ added: file.added, removed: file.removed, patch },
  };
}

export function reviewDiffBody(
  review: Review,
  diff: Extract<RunDiff, { readonly kind: 'diff' | 'too-large' }>,
): z.input<typeof reviewDiffSchema> {
  const names = { review_id: review.id, commit: review.commit, base_commit: review.baseCommit };
  return diff.kind === 'diff'
    ? { ...names, complete: true, files: diff.files.map((file) => fileBody(file, file.patch)) }
    : { ...names, complete: false, files: diff.files.map((file) => fileBody(file, null)) };
}
