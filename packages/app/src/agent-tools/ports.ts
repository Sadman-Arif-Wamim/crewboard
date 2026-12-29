import type {
  Artifact,
  ArtifactAttached,
  Lane,
  LeasedStageJob,
  ReviewRequest,
  ReviewRequested,
  TicketKey,
  TicketStatus,
  TicketTitle,
  ToolCallDecided,
} from '@crewboard/domain';
import type { CancellationSignal, OrgId, ProjectId, TicketId } from '@crewboard/kernel';

/**
 * Where the policy's decisions on tool calls are recorded (ADR 0011): as events. Outside a write it
 * commits each one by itself; inside one, the decision commits with what the call wrote.
 */
export interface ToolCallLog {
  record(decided: ToolCallDecided, traceId: string, signal: CancellationSignal): Promise<void>;
}

/** A ticket another one waits for, as an agent sees it. */
export interface TicketDependency {
  readonly id: TicketId;
  readonly key: TicketKey;
  readonly title: TicketTitle;
  readonly lane: Lane;
  readonly status: TicketStatus;
}

export interface DependencyReader {
  /** The tickets that `ticketId` waits for, in id order; none if the project lacks the ticket. */
  dependenciesOf(
    orgId: OrgId,
    projectId: ProjectId,
    ticketId: TicketId,
    signal: CancellationSignal,
  ): Promise<readonly TicketDependency[]>;
}

/** A job's artifacts, inside the transaction of a fenced write that has locked the job. */
export interface AgentArtifactStore {
  countOf(job: LeasedStageJob): Promise<number>;
  /** Stores the document with the lease's token, and appends its event. */
  add(
    job: LeasedStageJob,
    artifact: Artifact,
    event: ArtifactAttached,
    traceId: string,
  ): Promise<void>;
}

/** Runs' requests for a review, inside the transaction of a write that has locked the job. */
export interface AgentReviewStore {
  /** Whether the run asked already, under the lease it holds now. */
  isRequested(job: LeasedStageJob): Promise<boolean>;
  /** Stores the request with the lease's token, and appends its event. */
  add(
    job: LeasedStageJob,
    request: ReviewRequest,
    event: ReviewRequested,
    traceId: string,
  ): Promise<void>;
}
