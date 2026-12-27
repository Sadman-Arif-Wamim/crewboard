// What a member sees about a project's main (ADR 0055), and whether its pipeline runs its tests.
import {
  projectNotFound,
  readProjectSummary,
  type MadeSummary,
  type ProjectSummaryReader,
  type Tracer,
} from '@crewboard/app';
import { installCommands, testAdvice, testCommands, type ProjectSummary } from '@crewboard/domain';
import { ProjectId } from '@crewboard/kernel';
import { defaultPipelineFile, pipelineSpecPath } from '@crewboard/pipeline-spec';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { pathRouteOrganizationHeader, type WriteDeps } from '../http/idempotency.ts';
import { domainProblem, problemResponse, sendProblem, serverProblem } from '../http/problems.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import { summaryBody, summarySchema } from './summary-body.ts';

export interface ProjectSummaryRouteDeps {
  readonly summaryReader: ProjectSummaryReader;
  readonly writeDeps: WriteDeps;
  readonly tracer: Tracer;
}

const responseSchema = z.object({
  summary: summarySchema
    .extend({ commit: z.string().describe('The commit of main it describes.') })
    .nullable()
    .describe('Null until crewboard has read the project.'),
  test_advice: z
    .object({
      kind: z
        .enum(['none', 'add_pipeline', 'pipeline_differs', 'no_tests_found', 'invalid_pipeline'])
        .describe(
          'add_pipeline: the project has no pipeline file, and the default pipeline runs another command than its files speak for. pipeline_differs: its own pipeline file does. no_tests_found: the default pipeline runs its command although the project seems to have none.',
        ),
      pipeline_file: z
        .object({ path: z.string(), text: z.string() })
        .nullable()
        .describe('The file to add; only with add_pipeline.'),
    })
    .describe('Whether crewboard’s pipeline runs the project’s tests. A hint: nothing is changed.'),
});

/** The default pipeline with the project's own commands, as a file its people can add. */
export function suggestedPipeline({
  test,
  install,
}: Pick<ProjectSummary, 'install'> & {
  readonly test: NonNullable<ProjectSummary['test']>;
}): string {
  const { stages, ...rest } = defaultPipelineFile;
  const commands = {
    // Without a pipeline file a runner sees to npm's lockfile itself; with one, only the file counts.
    ...(install === null ? {} : { setup_command: installCommands[install] }),
    test_command: testCommands[test.tool],
  };
  const suggested = stages.map((stage) =>
    'test_command' in stage ? { ...stage, ...commands } : stage,
  );
  return `${JSON.stringify({ ...rest, stages: suggested }, null, 2)}\n`;
}

function adviceBody(made: MadeSummary | undefined): z.input<typeof responseSchema>['test_advice'] {
  if (made === undefined) {
    return { kind: 'none', pipeline_file: null };
  }
  const { test, install } = made.summary;
  const kind = testAdvice(made.summary);
  return {
    kind,
    pipeline_file:
      kind === 'add_pipeline' && test !== null
        ? { path: pipelineSpecPath, text: suggestedPipeline({ test, install }) }
        : null,
  };
}

export function registerProjectSummaryRoute(
  app: FastifyInstance,
  deps: ProjectSummaryRouteDeps,
): void {
  app.withTypeProvider<ZodTypeProvider>().get(
    '/v1/orgs/:org_id/projects/:project_id/summary',
    {
      schema: {
        summary: 'Describes what the project’s main holds, and whether its pipeline runs its tests',
        description:
          'crewboard reads main after each change, so for a moment this may describe the commit before.',
        tags: ['projects'],
        params: z.object({ org_id: z.string(), project_id: z.string() }),
        headers: z.looseObject({ 'crewboard-org-id': pathRouteOrganizationHeader }),
        response: {
          200: responseSchema,
          400: problemResponse('Crewboard-Org-Id names another organization'),
          401: problemResponse('The request does not say who sent it'),
          403: problemResponse('The caller is not a member of the organization'),
          404: problemResponse('The organization has no project with that ID'),
        },
      },
    },
    async (request, reply) => {
      const signal = requestSignalOf(request);
      const context = await deps.writeDeps.requestContextOf(request, signal, 'path');
      if (!context.ok) {
        const { code, message } = context.error;
        return sendProblem(reply, serverProblem(request, code, message));
      }
      const projectId = ProjectId.parse(request.params.project_id);
      const found = projectId.ok
        ? await readProjectSummary(
            { reader: deps.summaryReader, tracer: deps.tracer },
            { orgId: context.value.orgId, projectId: projectId.value },
            signal,
          )
        : undefined;
      if (found?.ok !== true) {
        // An ID that does not parse names no project either.
        return sendProblem(reply, domainProblem(request, projectNotFound));
      }
      const made = found.value;
      return {
        summary: made === undefined ? null : { commit: made.commit, ...summaryBody(made.summary) },
        test_advice: adviceBody(made),
      };
    },
  );
}
