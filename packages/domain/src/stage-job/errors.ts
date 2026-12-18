import type { DomainError } from '@crewboard/kernel';

/** The organization has no stage job with that ID (HTTP 404). */
export type StageJobNotFound = DomainError<'StageJobNotFound'>;

/** The stage job is not queued: a runner holds it, or it has ended. */
export type StageJobNotClaimable = DomainError<'StageJobNotClaimable'>;

/**
 * A result names a commit that is not the tip of the run's branch: the runner must push the
 * branch before it completes the job with its commit (ADR 0029).
 */
export type RunBranchMissing = DomainError<'RunBranchMissing'>;

/**
 * The request is for the other kind of job: a ticket's work on a planner's job, such as reading
 * its ticket or pushing its branch, or a planner's on a ticket's (HTTP 409).
 */
export type WrongJobKind = DomainError<'WrongJobKind'>;

/** A planner's job may succeed only once its run proposed a plan (HTTP 409, ADR 0037). */
export type PlanNotProposed = DomainError<'PlanNotProposed'>;
