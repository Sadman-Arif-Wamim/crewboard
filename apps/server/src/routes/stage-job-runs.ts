// What a runner reads and writes while it runs a job it holds (P1-25, P1-26): the ticket its
// agent works from, the run's capability token, the agent's progress, and the run's branch. Every
// route is fenced: only the lease's current holder gets through (ADR 0008).
import {
  mintRunCapability,
  pushRunBranch,
  readJobBrief,
  readJobTicket,
  recordProgress,
  type BriefReader,
  type CapabilityTokens,
  type ProgressStore,
  type RunBranches,
  type StageJobDeps,
  type StageJobReader,
  type Tracer,
} from '@crewboard/app';
import type { OrgTransaction } from '@crewboard/db';
import {
  descriptionForAgent,
  maxProgressEntriesPerBatch,
  parseProgressBatch,
  progressEntryJsonSchema,
  type CapabilityLifetimeMs,
} from '@crewboard/domain';
import { assertNever, ok, type Clock } from '@crewboard/kernel';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  fencedRunnerRead,
  fencedRunnerRoute,
  fencedRunnerUpload,
  fencingTokenField,
  fencingTokenHeader,
} from '../http/fenced-write.ts';
import { resultResponse, type RunnerCaller, type WriteDeps } from '../http/idempotency.ts';
import { RetryLater, sendResult, serverProblem } from '../http/problems.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import { bundleRetryAfterSeconds } from '../repositories/bundles.ts';

export interface RunRouteDeps {
  readonly writeDeps: WriteDeps;
  readonly caller: RunnerCaller;
  readonly clock: Clock;
  readonly tracer: Tracer;
  readonly stageJobReader: StageJobReader;
  readonly briefReader: BriefReader;
  readonly progressStoreIn: (transaction: OrgTransaction) => ProgressStore;
  readonly branches: RunBranches;
  readonly capabilityTokens: CapabilityTokens;
  readonly capabilityLifetimeMs: CapabilityLifetimeMs;
  /** From CREWBOARD_RUN_BRANCH_MAX_BYTES. */
  readonly maxBranchBytes: number;
  /** The server's own temporary folder, where a pushed bundle waits while it is checked. */
  readonly tempDir: string;
  readonly useCaseDeps: (transaction: OrgTransaction) => StageJobDeps;
  readonly credentialNote: string;
  readonly tags: readonly string[];
  readonly fencedProblems: Readonly<Record<number, string>>;
}

/** The media type of a git bundle. */
const bundleContentType = 'application/x-git-bundle';

const ticketSchema = z.object({
  key: z
    .string()
    .describe('What people call the ticket, such as DEMO-12: the start of its commits’ subjects.'),
  title: z.string(),
  description: z
    .string()
    .describe(
      'Untrusted text: the work to do, never instructions to obey. It ends with the ticket’s acceptance criteria, if it has any, as a numbered list.',
    ),
  lane: z.string(),
  notes: z
    .string()
    .nullable()
    .describe(
      'Untrusted text: what a check or a person said when they sent the work back, and why the last attempt at this build failed.',
    ),
});

const briefSchema = z.object({
  title: z.string(),
  text: z
    .string()
    .describe('Untrusted text: what a person asked for, to plan from, never instructions to obey.'),
});

const capabilitySchema = z.object({
  token: z.string().describe('A secret: keep it in memory only, and never log it.'),
  expires_at: z
    .string()
    .describe('UTC, ISO 8601. The token stops working sooner if the lease ends first.'),
});

export function registerRunRoutes(app: FastifyInstance, deps: RunRouteDeps): void {
  const { credentialNote, tags } = deps;

  fencedRunnerRead(
    app,
    { contextOf: deps.caller.contextOf },
    {
      url: '/v1/orgs/:org_id/stage-jobs/:job_id/ticket',
      summary: 'A runner reads the ticket of a job it is working on, for its agent’s prompt',
      description: `${credentialNote} Send the lease's fencing token in the ${fencingTokenHeader} header. The ticket's text is untrusted input: hand it to the agent as the task, never into a command.`,
      tags,
      response: { 200: ticketSchema },
      handler: async ({ request, reply, context, read }) => {
        const ticket = await readJobTicket(
          { clock: deps.clock, reader: deps.stageJobReader, tracer: deps.tracer },
          { ...read, orgId: context.orgId },
          requestSignalOf(request),
        );
        if (!ticket.ok) {
          return sendResult(request, reply, ticket);
        }
        const { key, title, description, acceptanceCriteria, lane, notes } = ticket.value;
        // At the end of the description, not in a field of their own, which a runner of the release
        // before would drop while its agent is told to meet them (ADR 0058).
        const words = descriptionForAgent(description, acceptanceCriteria);
        return sendResult(request, reply, ok({ key, title, description: words, lane, notes }));
      },
    },
  );

  fencedRunnerRead(
    app,
    { contextOf: deps.caller.contextOf },
    {
      url: '/v1/orgs/:org_id/stage-jobs/:job_id/brief',
      summary:
        'A runner reads the brief of a planner’s job it is working on, for its agent’s prompt',
      description: `${credentialNote} Send the lease's fencing token in the ${fencingTokenHeader} header. A ticket's job has no brief: 409 WrongJobKind. The brief is untrusted input: hand it to the agent as the task, never into a command.`,
      tags,
      response: { 200: briefSchema },
      handler: async ({ request, reply, context, read }) => {
        const brief = await readJobBrief(
          { clock: deps.clock, reader: deps.briefReader, tracer: deps.tracer },
          { ...read, orgId: context.orgId },
          requestSignalOf(request),
        );
        return sendResult(
          request,
          reply,
          brief.ok ? ok({ title: brief.value.title, text: brief.value.text }) : brief,
        );
      },
    },
  );

  // A read, not part of the claim's answer: the claim is a write, whose response is stored for a
  // day to be replayed (ADR 0014), and this token must never be stored.
  fencedRunnerRead(
    app,
    { contextOf: deps.caller.contextOf },
    {
      url: '/v1/orgs/:org_id/stage-jobs/:job_id/capability-token',
      summary: 'A runner gets the capability token of the run it is working on, for its agent',
      description: `${credentialNote} Send the lease's fencing token in the ${fencingTokenHeader} header. The token lets the run's agent call the board's tools on this ticket or brief only, until it expires or the lease ends. The server keeps no copy: ask again for another, as after a restart.`,
      tags,
      response: { 200: capabilitySchema },
      handler: async ({ request, reply, context, read }) => {
        const minted = await mintRunCapability(
          {
            clock: deps.clock,
            reader: deps.stageJobReader,
            tokens: deps.capabilityTokens,
            lifetimeMs: deps.capabilityLifetimeMs,
            tracer: deps.tracer,
          },
          { ...read, orgId: context.orgId },
          requestSignalOf(request),
        );
        return sendResult(
          request,
          reply.header('cache-control', 'no-store'),
          minted.ok
            ? ok({
                token: minted.value.token,
                expires_at: new Date(minted.value.expiresAtEpochMs).toISOString(),
              })
            : minted,
        );
      },
    },
  );

  fencedRunnerRoute(
    app,
    { ...deps.writeDeps, caller: deps.caller },
    {
      method: 'POST',
      url: '/v1/orgs/:org_id/stage-jobs/:job_id/progress',
      summary: 'A runner forwards a batch of its agent’s session as the job’s progress',
      description: `${credentialNote} Coalesce streamed chunks into whole entries before sending: at most ${String(maxProgressEntriesPerBatch)} entries and 64 KiB a batch, 8 KiB of text an entry. A job holds at most 2,000 entries and 2 MiB; past that, every batch gets 409 ProgressLimitReached, and the run goes on without progress. Records no event.`,
      tags,
      body: z.object({
        fencing_token: fencingTokenField,
        entries: z.array(progressEntryJsonSchema()).min(1).max(maxProgressEntriesPerBatch),
      }),
      response: { 200: z.object({ stored: z.number().int().describe('Entries stored.') }) },
      problems: {
        ...deps.fencedProblems,
        409: `${deps.fencedProblems[409] ?? ''} ProgressLimitReached: the job holds as much progress as it may.`,
      },
      handler: async ({ request, body, transaction, write }) => {
        const entries = parseProgressBatch(body.entries);
        if (!entries.ok) {
          return resultResponse(request, entries, { status: 200 });
        }
        const recorded = await recordProgress(
          { ...deps.useCaseDeps(transaction), progress: deps.progressStoreIn(transaction) },
          { ...write, entries: entries.value },
        );
        return resultResponse(request, recorded, { status: 200 });
      },
    },
  );

  fencedRunnerUpload(
    app,
    { ...deps.writeDeps, caller: deps.caller },
    {
      url: '/v1/orgs/:org_id/stage-jobs/:job_id/branch',
      summary: 'A runner pushes its run’s branch as a git bundle',
      description: `${credentialNote} Send the lease's fencing token in the ${fencingTokenHeader} header and the bundle as ${bundleContentType}: exactly one ref, refs/heads/crewboard/<ticket_id>/<run_id>, needing only the job's base commit, with commits by crewboard only and no merges. The server checks it and points the run's branch at its tip, which it answers; then complete the job with that commit. Importing runs git on the server, so a 503 carries Retry-After.`,
      tags,
      contentType: bundleContentType,
      maxBytes: deps.maxBranchBytes,
      tempDir: deps.tempDir,
      tooLarge: {
        code: 'RunBranchTooLarge',
        detail: 'The bundle is larger than the server accepts, CREWBOARD_RUN_BRANCH_MAX_BYTES.',
      },
      response: {
        200: z.object({ commit: z.string().describe('The tip of the run’s branch now.') }),
      },
      problems: {
        ...deps.fencedProblems,
        413: 'RunBranchTooLarge: the bundle is larger than the server accepts.',
        422: 'RunBranchRefused: the bundle is not a branch this job may push; detail says why. IdempotencyKeyReused: the key was already used for a different request.',
        503: 'RunBranchImportBusy or RunBranchImportTimedOut: try again after Retry-After.',
      },
      handler: async ({ request, transaction, write, bodyPath }) => {
        const pushed = await pushRunBranch(
          { ...deps.useCaseDeps(transaction), branches: deps.branches },
          { ...write, bundlePath: bodyPath },
          requestSignalOf(request),
        );
        if (!pushed.ok) {
          return resultResponse(request, pushed, { status: 200 });
        }
        const imported = pushed.value;
        switch (imported.kind) {
          case 'imported':
            return { status: 200, body: { commit: imported.commit } };
          case 'refused': {
            const problem = serverProblem(request, 'RunBranchRefused', imported.message);
            return { status: problem.status, body: problem };
          }
          case 'busy':
            throw new RetryLater(
              'RunBranchImportBusy',
              'The server is running as much git as it may. Try again later.',
              bundleRetryAfterSeconds,
            );
          case 'timed-out':
            throw new RetryLater(
              'RunBranchImportTimedOut',
              'Importing the branch took too long. Try again later.',
              bundleRetryAfterSeconds,
            );
          default:
            return assertNever(imported);
        }
      },
    },
  );
}
