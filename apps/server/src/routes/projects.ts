import {
  createProject,
  defaultPageSize,
  listProjects,
  maxPageSize,
  type CreatedProject,
  type ProjectReader,
  type ProjectStore,
  type Tracer,
} from '@crewboard/app';
import type { OrgTransaction } from '@crewboard/db';
import {
  maxNameLength,
  seedNames,
  seedOf,
  type Project,
  type RepositoryImport,
} from '@crewboard/domain';
import { map, ok, ProjectId, type Clock, type IdGenerator } from '@crewboard/kernel';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  pathRouteOrganizationHeader,
  resultResponse,
  writeRoute,
  type WriteDeps,
} from '../http/idempotency.ts';
import { problemResponse, sendProblem, serverProblem } from '../http/problems.ts';
import { signedInUserOf } from '../http/request-context.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import type { ExportDeps } from './exports.ts';
import { idCursor, parseIdCursor } from './id-cursor.ts';
import { importAttemptBody, importAttemptSchema } from './import-body.ts';
import type { ImportDeps } from './imports.ts';

/** What the project routes need from the composition root. */
export interface ProjectDeps extends ImportDeps, ExportDeps {
  /** Projects inside a write route's transaction, which also records its idempotency key. */
  readonly projectStoreIn: (transaction: OrgTransaction) => ProjectStore;
  /** Pages of projects, each read in a transaction of its own. */
  readonly projectReader: ProjectReader;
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
  seed: z
    .string()
    .nullable()
    .describe('The seed its repository started from; null when it started empty or is imported.'),
  created_at: z.string().describe('UTC, ISO 8601.'),
  repository_status: z
    .enum(['setting_up', 'ready'])
    .describe(
      'setting_up until the project’s repository exists with its first commit, then ready. A new project is always setting_up; one whose repository is imported stays so until an import succeeds.',
    ),
  import: z
    .object({
      max_bytes: z.number().int().describe('The largest repository the server accepts.'),
      allowed_hosts: z
        .array(z.string())
        .describe(
          'The hosts a repository can be imported from by its address. Empty when the server takes bundles only.',
        ),
      attempt: importAttemptSchema
        .nullable()
        .describe('The latest attempt; null before the first one.'),
    })
    .nullable()
    .describe('Set when a person imports the project’s repository; null for any other project.'),
});

function projectBody(
  project: Project,
  isRepositoryReady: boolean,
  imports: Pick<ImportDeps, 'maxImportBytes' | 'importHosts'>,
  latestImport: RepositoryImport | undefined,
) {
  return {
    id: project.id,
    key: project.key,
    name: project.name,
    seed: seedOf(project.startingPoint) ?? null,
    created_at: new Date(project.createdAtEpochMs).toISOString(),
    repository_status: isRepositoryReady ? ('ready' as const) : ('setting_up' as const),
    import:
      project.startingPoint.kind === 'import'
        ? {
            max_bytes: imports.maxImportBytes,
            allowed_hosts: [...imports.importHosts],
            attempt: latestImport === undefined ? null : importAttemptBody(latestImport),
          }
        : null,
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
    body: z
      .object({
        // Generous limits: the domain parses both, and its messages say what is allowed.
        name: z.string().max(maxNameLength * 4),
        key: z.string().max(100).describe('Case does not matter: crew is stored as CREW.'),
        // Any string, so an unknown seed gets the domain's UnknownSeed rather than a schema error.
        seed: z
          .string()
          .max(100)
          .optional()
          .describe(
            `The seed the project's repository starts from, one of: ${seedNames.join(', ')}. Leave it out for an empty repository.`,
          ),
        import: z
          .boolean()
          .optional()
          .describe(
            'True to import a repository you already have: next, upload it to the project’s imports/bundle, or name its address in imports/url. Such a project has no seed.',
          ),
      })
      .refine((body) => body.import !== true || body.seed === undefined, {
        path: ['seed'],
        error: 'An imported project has no seed. Leave one of them out.',
      }),
    response: {
      201: projectSchema.describe(
        'Created. Crewboard-Event-Seq holds the seq of its project.created event.',
      ),
    },
    problems: {
      409: 'The organization already has a project with that key',
      422: 'The name or the key is invalid, or the seed is unknown',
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
          seed: body.seed,
          isImported: body.import === true,
          traceId: deps.traceId(),
        },
      );
      return resultResponse(
        request,
        // Its repository is set up after the project commits, by a workflow of its own.
        map(created, ({ project }: CreatedProject) => projectBody(project, false, deps, undefined)),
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

  app.withTypeProvider<ZodTypeProvider>().get(
    '/v1/orgs/:org_id/projects',
    {
      schema: {
        summary: 'Lists the organization’s projects, a page at a time',
        tags,
        params: z.object({ org_id: z.string() }),
        headers: z.looseObject({ 'crewboard-org-id': pathRouteOrganizationHeader }),
        querystring: z.object({
          limit: z.coerce
            .number()
            .int()
            .min(1)
            .max(maxPageSize)
            .default(defaultPageSize)
            .describe('How many projects the page holds at most.'),
          cursor: z
            .string()
            .max(200)
            .optional()
            .describe(
              'The next_cursor of the previous page, unchanged. Leave it out for the first.',
            ),
        }),
        response: {
          200: z
            .object({
              items: z.array(projectSchema).describe('In the order the projects were created.'),
              next_cursor: z
                .string()
                .nullable()
                .describe('Where the next page starts; null on the last page.'),
            })
            .describe(
              'A page. Crewboard-Event-Seq holds the seq of the organization’s latest event when it was read: open the live feed with ?after= set to it to miss nothing.',
            ),
          400: problemResponse(
            'The limit or the cursor is invalid, or Crewboard-Org-Id names another organization',
          ),
          401: problemResponse('The request does not say who sent it'),
          403: problemResponse('The caller is not a member of the organization'),
        },
      },
    },
    async (request, reply) => {
      const signal = requestSignalOf(request);
      const context = await deps.writeDeps.requestContextOf(request, signal, 'path');
      if (!context.ok) {
        return sendProblem(
          reply,
          serverProblem(request, context.error.code, context.error.message),
        );
      }
      const { cursor, limit } = request.query;
      const afterId = cursor === undefined ? ok(undefined) : parseIdCursor(ProjectId, cursor);
      if (!afterId.ok) {
        return sendProblem(reply, serverProblem(request, 'InvalidCursor', afterId.error.message));
      }
      const page = await listProjects(
        { reader: deps.projectReader, tracer: deps.tracer },
        { orgId: context.value.orgId, afterId: afterId.value, limit },
        signal,
      );
      reply.header(eventSeqHeader, String(page.eventSeq));
      return {
        items: page.projects.map((project) =>
          projectBody(
            project,
            page.readyRepositories.has(project.id),
            deps,
            page.latestImports.get(project.id),
          ),
        ),
        next_cursor: page.nextAfterId === undefined ? null : idCursor(page.nextAfterId),
      };
    },
  );
}
