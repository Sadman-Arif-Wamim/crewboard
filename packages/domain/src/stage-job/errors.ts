import type { DomainError } from '@crewboard/kernel';

/** The organization has no stage job with that ID (HTTP 404). */
export type StageJobNotFound = DomainError<'StageJobNotFound'>;

/** The stage job is finished, or another runner's lease on it has not run out. */
export type StageJobNotClaimable = DomainError<'StageJobNotClaimable'>;

/**
 * A result names a commit that is not the tip of the run's branch: the runner must push the
 * branch before it completes the job with its commit (ADR 0029).
 */
export type RunBranchMissing = DomainError<'RunBranchMissing'>;
