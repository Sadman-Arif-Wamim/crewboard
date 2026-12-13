import {
  decideCreateProject,
  parseProjectKey,
  parseProjectName,
  type InvalidName,
  type InvalidProjectKey,
  type Project,
} from '@crewboard/domain';
import {
  ok,
  type Clock,
  type IdGenerator,
  type OrgId,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { ProjectKeyTaken, ProjectStore } from './ports.ts';

export interface CreateProjectDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly store: ProjectStore;
  readonly tracer: Tracer;
}

export interface CreatedProject {
  readonly project: Project;
  /** The `seq` of its `project.created` event: the write's consistency token. */
  readonly eventSeq: number;
}

export type CreateProjectFailure = InvalidName | InvalidProjectKey | ProjectKeyTaken;

/** Creates a project in the organization, as one of its members. */
export function createProject(
  deps: CreateProjectDeps,
  input: {
    readonly orgId: OrgId;
    readonly createdBy: UserId;
    readonly name: string;
    readonly key: string;
    /** The W3C trace ID of the request, recorded on the event. */
    readonly traceId: string;
  },
): Promise<Result<CreatedProject, CreateProjectFailure>> {
  return inUseCaseSpan(deps.tracer, 'createProject', async () => {
    const name = parseProjectName(input.name);
    if (!name.ok) {
      return name;
    }
    const key = parseProjectKey(input.key);
    if (!key.ok) {
      return key;
    }
    const decision = decideCreateProject(deps, {
      orgId: input.orgId,
      key: key.value,
      name: name.value,
      createdBy: input.createdBy,
    });
    const recorded = await deps.store.create(decision, input.traceId);
    if (!recorded.ok) {
      return recorded;
    }
    return ok({ project: decision.project, eventSeq: recorded.value.eventSeq });
  });
}
