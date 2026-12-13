import { createProject, type CreatedProject, type ProjectStore, type Tracer } from '@crewboard/app';
import type { OrgTransaction } from '@crewboard/db';
import { maxNameLength, type Project } from '@crewboard/domain';
import { map, type Clock, type IdGenerator } from '@crewboard/kernel';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { resultResponse, writeRoute, type WriteDeps } from '../http/idempotency.ts';
import { signedInUserOf } from '../http/request-context.ts';

/** What the project routes need from the composition root. */
export interface ProjectDeps {
  /** Projects inside a write route's transaction, which also records its idempotency key. */
  readonly projectStoreIn: (transaction: OrgTransaction) => ProjectStore;
}

export interface ProjectRouteDeps extends ProjectDeps {
  readonly writeDeps: WriteDeps;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly tracer: Tracer;
  /** The W3C trace ID of the current request, recorded on the project's event. */
  readonly traceId: () => string;
}

const tags = ['projects'];

/** The header that carries a write's consistency token: the `seq` of the event it appended. */
export const eventSeqHeader = 'crewboard-event-seq';

const projectSchema = z.object({
  id: z.string(),
  key: z.string().describe('Unique in the organization: 2 to 10 uppercase letters and digits.'),
  name: z.string(),
  created_at: z.string().describe('UTC, ISO 8601.'),
});

function projectBody(project: Project) {
  return {
    id: project.id,
    key: project.key,
    name: project.name,
    created_at: new Date(project.createdAtEpochMs).toISOString(),
  };
}

/** Registers the organization's project endpoints. */
export function registerProjectRoutes(app: FastifyInstance, deps: ProjectRouteDeps): void {
  writeRoute(app, deps.writeDeps, {
    method: 'POST',
    url: '/v1/orgs/:org_id/projects',
    organization: 'path',
    summary: 'Creates a project in the organization',
    tags,
    params: z.object({ org_id: z.string() }),
    body: z.object({
      // Generous limits: the domain parses both, and its messages say what is allowed.
      name: z.string().max(maxNameLength * 4),
      key: z.string().max(100).describe('Case does not matter: crew is stored as CREW.'),
    }),
    response: {
      201: projectSchema.describe(
        'Created. Crewboard-Event-Seq holds the seq of its project.created event.',
      ),
    },
    problems: {
      409: 'The organization already has a project with that key',
      422: 'The name or the key is invalid',
    },
    handler: async ({ request, body, context, transaction }) => {
      const created = await createProject(
        {
          clock: deps.clock,
          ids: deps.ids,
          store: deps.projectStoreIn(transaction),
          tracer: deps.tracer,
        },
        {
          orgId: context.orgId,
          createdBy: signedInUserOf(context),
          name: body.name,
          key: body.key,
          traceId: deps.traceId(),
        },
      );
      return resultResponse(
        request,
        map(created, ({ project }: CreatedProject) => projectBody(project)),
        {
          status: 201,
          ...(created.ok
            ? {
                headers: {
                  location: `/v1/orgs/${context.orgId}/projects/${created.value.project.id}`,
                  [eventSeqHeader]: String(created.value.eventSeq),
                },
              }
            : {}),
        },
      );
    },
  });
}
