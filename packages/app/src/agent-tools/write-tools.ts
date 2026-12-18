// The board's tools that write (P1-30). Each is a fenced write (ADR 0008): it locks the job and asks
// the policy about the locked one, so a capability whose lease was taken over changes nothing.
import {
  admitArtifact,
  admitProgress,
  attachArtifact,
  parseArtifactDraft,
  parsePlanDraft,
  parseProgressBatch,
  parseReviewSummary,
  proposePlan,
  requestReview,
  type AgentTool,
  type ArtifactLimitReached,
  type BriefDecided,
  type BriefNotFound,
  type InvalidPlan,
  type InvalidArtifact,
  type InvalidProgress,
  type InvalidReviewSummary,
  type LeasedStageJob,
  type ProgressLimitReached,
  type ReviewAlreadyRequested,
  type ToolCallRefusal,
} from '@crewboard/domain';
import {
  err,
  ok,
  PlanProposalId,
  type ArtifactId,
  type CancellationSignal,
  type Clock,
  type IdGenerator,
  type Result,
} from '@crewboard/kernel';
import { briefNotFound, type BriefStore } from '../plans/ports.ts';
import type { ProgressStore, StageJobStore } from '../stage-jobs/ports.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import { decideAndRecord, type AgentCall } from './decide.ts';
import type { AgentArtifactStore, AgentReviewStore, ToolCallLog } from './ports.ts';

/** Everything here works in one transaction, so a decision commits with what it allowed. */
export interface AgentWriteDeps {
  readonly clock: Clock;
  readonly store: StageJobStore;
  readonly log: ToolCallLog;
  readonly tracer: Tracer;
}

async function withAuthorizedJob<T, E>(
  deps: AgentWriteDeps,
  tool: AgentTool,
  call: AgentCall,
  signal: CancellationSignal,
  write: (job: LeasedStageJob) => Promise<Result<T, E>>,
): Promise<Result<T, E | ToolCallRefusal>> {
  const job = await deps.store.lock(call.capability.jobId);
  const decided = await decideAndRecord(deps, { ...call, tool, ticketId: undefined }, job, signal);
  return decided.ok ? write(decided.value) : decided;
}

/** Adds a message of the agent to its job's progress, within the job's limits. */
export function postAgentProgress(
  deps: AgentWriteDeps & { readonly progress: ProgressStore },
  call: AgentCall & { readonly text: string },
  signal: CancellationSignal,
): Promise<Result<undefined, ToolCallRefusal | InvalidProgress | ProgressLimitReached>> {
  return inUseCaseSpan(deps.tracer, 'postAgentProgress', () =>
    withAuthorizedJob<undefined, InvalidProgress | ProgressLimitReached>(
      deps,
      'post_progress',
      call,
      signal,
      async (job) => {
        const entries = parseProgressBatch([{ kind: 'message', text: call.text }]);
        if (!entries.ok) {
          return entries;
        }
        const admitted = admitProgress(await deps.progress.totals(job), entries.value);
        if (!admitted.ok) {
          return admitted;
        }
        await deps.progress.append(job, entries.value, deps.clock.nowEpochMs());
        return ok(undefined);
      },
    ),
  );
}

/** Attaches a text document to the run. */
export function attachAgentArtifact(
  deps: AgentWriteDeps & {
    readonly ids: IdGenerator;
    readonly artifacts: AgentArtifactStore;
    readonly maxArtifactBytes: number;
  },
  call: AgentCall & { readonly name: string; readonly text: string },
  signal: CancellationSignal,
): Promise<
  Result<
    { readonly artifactId: ArtifactId },
    ToolCallRefusal | InvalidArtifact | ArtifactLimitReached
  >
> {
  return inUseCaseSpan(deps.tracer, 'attachAgentArtifact', () =>
    withAuthorizedJob<{ readonly artifactId: ArtifactId }, InvalidArtifact | ArtifactLimitReached>(
      deps,
      'attach_artifact',
      call,
      signal,
      async (job) => {
        const draft = parseArtifactDraft(call, deps.maxArtifactBytes);
        if (!draft.ok) {
          return draft;
        }
        const admitted = admitArtifact(await deps.artifacts.countOf(job));
        if (!admitted.ok) {
          return admitted;
        }
        const { artifact, event } = attachArtifact(job, draft.value, deps);
        await deps.artifacts.add(job, artifact, event, call.traceId);
        return ok({ artifactId: artifact.id });
      },
    ),
  );
}

/** Records that the agent asks for a review of its work. It moves no ticket and passes no gate. */
export function requestAgentReview(
  deps: AgentWriteDeps & { readonly reviews: AgentReviewStore },
  call: AgentCall & { readonly summary: string },
  signal: CancellationSignal,
): Promise<Result<undefined, ToolCallRefusal | InvalidReviewSummary | ReviewAlreadyRequested>> {
  return inUseCaseSpan(deps.tracer, 'requestAgentReview', () =>
    withAuthorizedJob<undefined, InvalidReviewSummary | ReviewAlreadyRequested>(
      deps,
      'request_review',
      call,
      signal,
      async (job) => {
        const summary = parseReviewSummary(call.summary);
        if (!summary.ok) {
          return summary;
        }
        const alreadyRequested = await deps.reviews.isRequested(job);
        const review = requestReview(job, { summary: summary.value, alreadyRequested }, deps.clock);
        if (!review.ok) {
          return review;
        }
        await deps.reviews.add(job, review.value.request, review.value.event, call.traceId);
        return ok(undefined);
      },
    ),
  );
}

/** A proposal the planner made: its ID, and its place among the brief's proposals. */
export interface MadeProposal {
  readonly proposalId: PlanProposalId;
  readonly number: number;
}

/**
 * Proposes the planner's plan for its brief (ADR 0037). The plan is checked whole, and every
 * problem goes back to the agent at once; a valid plan becomes the brief's latest proposal, the
 * only one a person can approve. Only a planner's capability carries this tool.
 */
export function proposeAgentPlan(
  deps: AgentWriteDeps & { readonly ids: IdGenerator; readonly briefs: BriefStore },
  call: AgentCall & { readonly plan: unknown },
  signal: CancellationSignal,
): Promise<Result<MadeProposal, ToolCallRefusal | InvalidPlan | BriefDecided | BriefNotFound>> {
  return inUseCaseSpan(deps.tracer, 'proposeAgentPlan', () =>
    withAuthorizedJob<MadeProposal, InvalidPlan | BriefDecided | BriefNotFound>(
      deps,
      'propose_plan',
      call,
      signal,
      async (job) => {
        if (job.subject.kind !== 'brief') {
          throw new Error('A ticket’s run was allowed to propose a plan.');
        }
        const plan = parsePlanDraft(call.plan);
        if (!plan.ok) {
          return plan;
        }
        // Locked after the job, the order every writer of a planner's job and brief keeps.
        const brief = await deps.briefs.lockBrief(job.subject.briefId);
        if (brief === undefined) {
          return err(briefNotFound);
        }
        const number = (await deps.briefs.countProposals(brief.id)) + 1;
        const proposed = proposePlan(deps, brief, {
          id: PlanProposalId.generate(deps.ids),
          number,
          jobId: job.id,
          runId: job.runId,
          plan: plan.value,
        });
        if (!proposed.ok) {
          return proposed;
        }
        const { proposal, event } = proposed.value;
        await deps.briefs.saveProposal(proposed.value.brief, proposal, event, call.traceId);
        return ok({ proposalId: proposal.id, number });
      },
    ),
  );
}
