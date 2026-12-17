import type { DomainError } from '@crewboard/kernel';

/** The organization has no stage job with that ID (HTTP 404). */
export type StageJobNotFound = DomainError<'StageJobNotFound'>;

/** The stage job is finished, or another runner's lease on it has not run out. */
export type StageJobNotClaimable = DomainError<'StageJobNotClaimable'>;
