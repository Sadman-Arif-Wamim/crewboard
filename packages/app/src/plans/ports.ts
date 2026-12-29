import type {
  Brief,
  BriefNotFound,
  BriefPlanningFailed,
  BriefSubmitted,
  BriefText,
  BriefTitle,
  DependencyEdges,
  PlanApproval,
  PlanningBrief,
  PlanningFailedBrief,
  PlanProposal,
  PlanProposalNotFound,
  PlanProposed,
  PlanRejected,
  ProposedBrief,
  RejectedBrief,
  StageJob,
} from '@crewboard/domain';
import type {
  BriefId,
  CancellationSignal,
  OrgId,
  PlanProposalId,
  ProjectId,
  Result,
  RunId,
  StageJobId,
  TicketId,
} from '@crewboard/kernel';
import type { PipelineStore } from '../pipelines/ports.ts';
import type { ProjectNotFound } from '../projects/repository-ports.ts';
import type { TicketKeys } from '../tickets/ticket-name.ts';

export const briefNotFound: BriefNotFound = {
  code: 'BriefNotFound',
  message: 'The project has no such brief.',
};

export const planProposalNotFound: PlanProposalNotFound = {
  code: 'PlanProposalNotFound',
  message: 'The brief has no such proposal.',
};

/** Where a brief's event landed in the organization's log: its consistency token. */
export interface RecordedBrief {
  readonly eventSeq: number;
}

/**
 * Briefs and their proposals, inside one transaction of the organization that owns them. A
 * decision locks the project before the brief, so it and a change of the project's blockers run
 * one after the other (rule 5); a proposal locks only the brief. Every save is a conditional
 * update that throws when nothing matches.
 */
export interface BriefStore {
  /** Whether the project's repository is ready to plan from; undefined if there is no project. */
  repositoryReady(projectId: ProjectId): Promise<boolean | undefined>;
  insertBrief(brief: PlanningBrief, event: BriefSubmitted, traceId: string): Promise<RecordedBrief>;
  /**
   * Locks the project and reads its edges, so the approval's cycle check sees every edge committed
   * before it. Refuses a project the organization does not have.
   */
  lockProject(projectId: ProjectId): Promise<Result<DependencyEdges, ProjectNotFound>>;
  /** The brief, locked; undefined if the project, or the organization, has none with this ID. */
  lockBrief(briefId: BriefId): Promise<Brief | undefined>;
  /** One of the brief's proposals; undefined if it has none with this ID. */
  findProposal(briefId: BriefId, proposalId: PlanProposalId): Promise<PlanProposal | undefined>;
  /** How many proposals the brief has; read holding its lock, for the next one's number. */
  countProposals(briefId: BriefId): Promise<number>;
  saveProposal(
    brief: ProposedBrief,
    proposal: PlanProposal,
    event: PlanProposed,
    traceId: string,
  ): Promise<void>;
  /** Creates the approval's tickets and edges, makes the tickets Ready and records it all. */
  saveApproval(approval: PlanApproval, traceId: string): Promise<RecordedBrief>;
  saveRejection(brief: RejectedBrief, event: PlanRejected, traceId: string): Promise<RecordedBrief>;
  saveFailedPlanning(
    brief: PlanningFailedBrief,
    event: BriefPlanningFailed,
    traceId: string,
  ): Promise<void>;
  /** The keys of stored tickets, such as those an approval made. */
  ticketKeysOf(ticketIds: readonly TicketId[]): Promise<TicketKeys>;
  /** The `seq` of the organization's latest event, the token of a decision that changed nothing. */
  latestEventSeq(): Promise<number>;
}

/** A brief with its latest proposal, read in one snapshot. */
export interface BriefSnapshot {
  readonly brief: Brief;
  /** Those of the tickets its approval made. */
  readonly ticketKeys: TicketKeys;
  /** Undefined until the planner proposes. */
  readonly latestProposal: PlanProposal | undefined;
  /** The run of the brief's planner, once its first job is queued (ADR 0037); undefined before. */
  readonly plannerRunId: RunId | undefined;
  /** The `seq` of the organization's latest event in the same snapshot. */
  readonly eventSeq: number;
}

/** Where a page of a project's briefs starts, and how long it is. */
export interface BriefPageRequest {
  /** The page starts at the brief submitted just before this one; without it, at the newest. */
  readonly beforeId: BriefId | undefined;
  readonly limit: number;
}

/** A project's briefs read in one snapshot, with the organization's event log position in it. */
export interface BriefListSnapshot {
  /** Newest first. Brief IDs are UUIDv7, so ID order is the order they were submitted in. */
  readonly briefs: readonly Brief[];
  /** Those of the tickets that these briefs' approvals made. */
  readonly ticketKeys: TicketKeys;
  readonly eventSeq: number;
}

/** What a planner's agent is given to plan: a person's words, which it reads as text. */
export interface JobBrief {
  readonly title: BriefTitle;
  readonly text: BriefText;
}

/** Briefs read in snapshot transactions of the organization. */
export interface BriefReader {
  read(
    orgId: OrgId,
    projectId: ProjectId,
    briefId: BriefId,
    signal: CancellationSignal,
  ): Promise<Result<BriefSnapshot, ProjectNotFound | BriefNotFound>>;
  /** A page of the project's briefs, newest first. */
  list(
    orgId: OrgId,
    projectId: ProjectId,
    page: BriefPageRequest,
    signal: CancellationSignal,
  ): Promise<Result<BriefListSnapshot, ProjectNotFound>>;
  /**
   * The organization's job and, for a planner's job, its brief, from one snapshot; undefined if
   * the organization has no such job. A ticket's job has no brief.
   */
  findJobWithBrief(
    orgId: OrgId,
    jobId: StageJobId,
    signal: CancellationSignal,
  ): Promise<{ readonly job: StageJob; readonly brief: JobBrief | undefined } | undefined>;
}

/** What a brief's planning workflow writes: the brief, and the jobs of its planner's attempts. */
export interface PlannerStore
  extends
    BriefStore,
    Pick<PipelineStore, 'lockLatestJob' | 'queueJob' | 'saveAbandoned' | 'stageWait'> {}
