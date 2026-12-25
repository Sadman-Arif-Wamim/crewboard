// A person downloads a project, or the work of one run, as a git bundle (ADR 0052).
import {
  checkRepositoryExport,
  readRun,
  runNotFound,
  type RepositoryReader,
  type RunReader,
  type Tracer,
} from '@crewboard/app';
import { runBranchName } from '@crewboard/domain';
import { assertNever, ProjectId, RunId, type OrgId } from '@crewboard/kernel';
import { projectNotFound } from '@crewboard/app';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pathRouteOrganizationHeader, type WriteDeps } from '../http/idempotency.ts';
import { domainProblem, problemResponse, sendProblem, serverProblem } from '../http/problems.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import { bundleStream } from '../repositories/bundles.ts';
import {
  exportRetryAfterSeconds,
  type ExportRequest,
  type RepositoryExporter,
} from '../repositories/exports.ts';
import { bundleContentType } from './imports.ts';

/** What downloads need from the composition root. */
export interface ExportDeps {
  readonly repositoryReader: RepositoryReader;
  readonly exporter: RepositoryExporter;
}

export interface ExportRouteDeps extends ExportDeps {
  readonly writeDeps: WriteDeps;
  readonly runReader: RunReader;
  readonly tracer: Tracer;
}

const projectParams = z.object({ org_id: z.string(), project_id: z.string() });
const runParams = z.object({ org_id: z.string(), run_id: z.string() });

export function registerExportRoutes(app: FastifyInstance, deps: ExportRouteDeps): void {
  /** Registers one download; `answer` checks what is asked for and sends it. */
  const download = (
    options: {
      readonly url: string;
      readonly summary: string;
      readonly description: string;
      readonly tag: string;
      readonly params: z.ZodType;
      readonly problems: Readonly<Record<number, string>>;
    },
    answer: (request: FastifyRequest, reply: FastifyReply, orgId: OrgId) => Promise<FastifyReply>,
  ) => {
    app.get(
      options.url,
      {
        // A HEAD request would build a bundle for nobody.
        exposeHeadRoute: false,
        // The build and the wait for a slot have limits of their own.
        config: { streaming: true },
        schema: {
          summary: options.summary,
          description: `${options.description} Building it runs git on the server, which runners' work goes before, so it may take a while to start; a 503 carries Retry-After.`,
          tags: [options.tag],
          params: options.params,
          headers: z.looseObject({ 'crewboard-org-id': pathRouteOrganizationHeader }),
          response: {
            200: {
              description: 'The bundle (git bundle format): `git clone <file>` opens it',
              content: { [bundleContentType]: { schema: z.string() } },
            },
            400: problemResponse('Crewboard-Org-Id names another organization'),
            401: problemResponse('The request does not come from a signed-in person'),
            403: problemResponse('The caller is not a member of the organization'),
            503: problemResponse(
              'ExportBusy: the server is running as much git as it may. ExportTimedOut: the build ran too long. Try again after Retry-After.',
            ),
            ...Object.fromEntries(
              Object.entries(options.problems).map(([status, text]) => [
                status,
                problemResponse(text),
              ]),
            ),
          },
        },
      },
      async (request, reply) => {
        const signal = requestSignalOf(request);
        const context = await deps.writeDeps.requestContextOf(request, signal, 'path');
        return context.ok
          ? answer(request, reply, context.value.orgId)
          : sendProblem(reply, serverProblem(request, context.error.code, context.error.message));
      },
    );
  };

  const send = async (
    request: FastifyRequest,
    reply: FastifyReply,
    wanted: ExportRequest,
    fileName: string,
  ): Promise<FastifyReply> => {
    const build = await deps.exporter.build(wanted, requestSignalOf(request));
    switch (build.kind) {
      case 'built':
        return reply
          .code(200)
          .type(bundleContentType)
          .header('content-length', build.bundle.sizeBytes)
          .header('content-disposition', `attachment; filename="${fileName}"`)
          .header('cache-control', 'no-store')
          .send(bundleStream(build.bundle));
      case 'no-branch':
        return sendProblem(
          reply,
          serverProblem(request, 'RunHasNoWork', 'This run has no work to download.'),
        );
      case 'busy':
        return sendProblem(
          reply.header('retry-after', exportRetryAfterSeconds),
          serverProblem(request, 'ExportBusy', 'The server is busy with runs. Try again soon.'),
        );
      case 'timed-out':
        return sendProblem(
          reply.header('retry-after', exportRetryAfterSeconds),
          serverProblem(request, 'ExportTimedOut', 'Building the download took too long.'),
        );
      default:
        return assertNever(build);
    }
  };

  download(
    {
      url: '/v1/orgs/:org_id/projects/:project_id/bundle',
      summary: 'Downloads the project’s main branch, with its history, as a git bundle',
      description: 'Holds main and nothing else: no run’s branch, and no tags.',
      tag: 'projects',
      params: projectParams,
      problems: {
        404: 'The organization has no such project',
        409: 'RepositoryNotReady: the project’s repository is not ready',
      },
    },
    async (request, reply, orgId) => {
      const projectId = ProjectId.parse(projectParams.parse(request.params).project_id);
      if (!projectId.ok) {
        return sendProblem(reply, domainProblem(request, projectNotFound));
      }
      const wanted = { orgId, projectId: projectId.value };
      const checked = await checkRepositoryExport(
        { reader: deps.repositoryReader, tracer: deps.tracer },
        wanted,
        requestSignalOf(request),
      );
      return checked.ok
        ? send(
            request,
            reply,
            { ...wanted, runBranch: null },
            // A key is letters and digits only, so it is safe in the header.
            `${checked.value.projectKey.toLowerCase()}.bundle`,
          )
        : sendProblem(reply, domainProblem(request, checked.error));
    },
  );

  download(
    {
      url: '/v1/orgs/:org_id/runs/:run_id/bundle',
      summary: 'Downloads the work of a run as a git bundle',
      description: 'Holds the run’s branch with its history, and nothing else.',
      tag: 'runs',
      params: runParams,
      problems: {
        404: 'RunNotFound: the organization has no such run. RunHasNoWork: the run changed nothing, or has not pushed yet.',
      },
    },
    async (request, reply, orgId) => {
      const runId = RunId.parse(runParams.parse(request.params).run_id);
      if (!runId.ok) {
        return sendProblem(reply, domainProblem(request, runNotFound));
      }
      const run = await readRun(
        { reader: deps.runReader, tracer: deps.tracer },
        { orgId, runId: runId.value },
        requestSignalOf(request),
      );
      if (!run.ok) {
        return sendProblem(reply, domainProblem(request, run.error));
      }
      const { subject, projectId } = run.value;
      // A planner's run plans; it never changes the repository.
      if (subject.kind !== 'ticket') {
        return sendProblem(
          reply,
          serverProblem(request, 'RunHasNoWork', 'This run has no work to download.'),
        );
      }
      return send(
        request,
        reply,
        { orgId, projectId, runBranch: runBranchName(subject.ticketId, runId.value) },
        `run-${runId.value}.bundle`,
      );
    },
  );
}
