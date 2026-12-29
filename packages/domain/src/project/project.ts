import {
  err,
  ok,
  ProjectId,
  type Brand,
  type Clock,
  type DomainError,
  type IdGenerator,
  type OrgId,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import type { InvalidName } from '../identity/errors.ts';
import { parseName } from '../identity/names.ts';
import type { RepositoryOrigin } from './starting-point.ts';

/** The name of a project, shown on the board. */
export type ProjectName = Brand<string, 'ProjectName'>;

/**
 * A project's short code, unique in its organization, such as `CREW`. Its tickets' keys start with
 * it (`CREW-12`), so it is uppercase letters and digits only, starting with a letter, and it never
 * changes.
 */
export type ProjectKey = Brand<string, 'ProjectKey'>;

/** The key does not follow the rules. */
export type InvalidProjectKey = DomainError<'InvalidProjectKey'>;

export const minProjectKeyLength = 2;
export const maxProjectKeyLength = 10;

/** The same pattern the database checks. */
const projectKeyPattern = /^[A-Z][A-Z0-9]{1,9}$/;

/** Parses a project name, by the rules every name follows. */
export function parseProjectName(input: string): Result<ProjectName, InvalidName> {
  const name = parseName('projectName', input);
  // Safe: parseName is the definition of a valid project name.
  return name.ok ? ok(name.value as ProjectName) : name;
}

/**
 * Parses a project key: trimmed and uppercased, then 2 to 10 letters and digits, starting with a
 * letter. Only ASCII is uppercased, so a letter like `ß` cannot turn into two.
 */
export function parseProjectKey(input: string): Result<ProjectKey, InvalidProjectKey> {
  const key = input.trim().replace(/[a-z]/g, (letter) => letter.toUpperCase());
  if (!projectKeyPattern.test(key)) {
    return err({
      code: 'InvalidProjectKey',
      message: `The project key must be ${String(minProjectKeyLength)} to ${String(maxProjectKeyLength)} letters and digits, starting with a letter.`,
    });
  }
  // Safe: the pattern is the definition of a valid project key.
  return ok(key as ProjectKey);
}

export interface Project {
  readonly id: ProjectId;
  readonly orgId: OrgId;
  readonly key: ProjectKey;
  readonly name: ProjectName;
  /** Where its repository comes from. */
  readonly startingPoint: RepositoryOrigin;
  readonly createdAtEpochMs: number;
}

/**
 * Recorded when a project is created. Like every payload it holds IDs only, never the name or
 * key a person typed (ADR 0009).
 */
export interface ProjectCreated {
  readonly type: 'ProjectCreated';
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  readonly payload: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly createdBy: UserId;
  };
}

/** A new project and its event, written in one transaction. */
export interface ProjectDecision {
  readonly project: Project;
  readonly event: ProjectCreated;
}

export interface ProjectDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
}

/**
 * Decides what creating a project writes. Whether its key is free in the organization is for
 * storage to settle, in the same transaction.
 */
export function decideCreateProject(
  deps: ProjectDeps,
  input: {
    readonly orgId: OrgId;
    readonly key: ProjectKey;
    readonly name: ProjectName;
    readonly startingPoint: RepositoryOrigin;
    readonly createdBy: UserId;
  },
): ProjectDecision {
  const now = deps.clock.nowEpochMs();
  const project: Project = {
    id: ProjectId.generate(deps.ids),
    orgId: input.orgId,
    key: input.key,
    name: input.name,
    startingPoint: input.startingPoint,
    createdAtEpochMs: now,
  };
  return {
    project,
    event: {
      type: 'ProjectCreated',
      version: 1,
      occurredAtEpochMs: now,
      payload: { orgId: input.orgId, projectId: project.id, createdBy: input.createdBy },
    },
  };
}
