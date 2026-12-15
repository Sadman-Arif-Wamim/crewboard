import {
  err,
  ok,
  type Brand,
  type Clock,
  type DomainError,
  type OrgId,
  type ProjectId,
  type Result,
} from '@crewboard/kernel';

/**
 * A git commit's object ID: 40 lowercase hexadecimal digits. crewboard creates its repositories
 * with SHA-1 object IDs, git's default.
 */
export type CommitId = Brand<string, 'CommitId'>;

/** The value is not a git commit ID. */
export type InvalidCommitId = DomainError<'InvalidCommitId'>;

/** The same pattern the database checks. */
const commitIdPattern = /^[0-9a-f]{40}$/;

/** Parses a commit ID as git prints it. Uppercase is refused, as git never prints it. */
export function parseCommitId(input: string): Result<CommitId, InvalidCommitId> {
  if (!commitIdPattern.test(input)) {
    return err({
      code: 'InvalidCommitId',
      message: 'A commit ID is 40 lowercase hexadecimal digits.',
    });
  }
  // Safe: the pattern is the definition of a valid commit ID.
  return ok(input as CommitId);
}

/** A project's repository, once it exists with its first commit on `main`. */
export interface ProjectRepository {
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly initialCommit: CommitId;
  readonly readyAtEpochMs: number;
}

/** Recorded once per project, when its repository first exists. IDs only (ADR 0009). */
export interface RepositoryReady {
  readonly type: 'RepositoryReady';
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  readonly payload: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly initialCommit: CommitId;
  };
}

/** A ready repository and its event, written in one transaction. */
export interface RepositoryDecision {
  readonly repository: ProjectRepository;
  readonly event: RepositoryReady;
}

/**
 * Decides what recording a project's new repository writes. Whether it was already recorded is
 * for storage to settle, in the same transaction, so the event is appended only once.
 */
export function decideRepositoryReady(
  deps: { readonly clock: Clock },
  input: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly initialCommit: CommitId;
  },
): RepositoryDecision {
  const now = deps.clock.nowEpochMs();
  return {
    repository: { ...input, readyAtEpochMs: now },
    event: { type: 'RepositoryReady', version: 1, occurredAtEpochMs: now, payload: input },
  };
}
