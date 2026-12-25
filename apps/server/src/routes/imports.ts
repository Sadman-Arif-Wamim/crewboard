// A person uploads the repository a project starts from, as a git bundle (ADR 0051).
import {
  projectNotFound,
  requestImport,
  type ImportStore,
  type RepositoryReader,
  type Tracer,
} from '@crewboard/app';
import type { OrgTransaction } from '@crewboard/db';
import { err, map, ProjectId, type Clock, type IdGenerator } from '@crewboard/kernel';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { resultResponse, writeRoute, type WriteDeps } from '../http/idempotency.ts';
import { domainProblem, sendProblem, serverProblem } from '../http/problems.ts';
import { signedInUserOf } from '../http/request-context.ts';
import { requestSignalOf } from '../http/request-signal.ts';
import { acceptUploads } from '../http/streamed-upload.ts';
import { uploadRetryAfterSeconds, type ImportUploads } from '../repositories/import-uploads.ts';
import { importAttemptBody, importAttemptSchema } from './import-body.ts';
import { eventSeqHeader } from './projects.ts';

/** What importing needs from the composition root. */
export interface ImportDeps {
  /** Attempts inside a write route's transaction, which also records its idempotency key. */
  readonly importStoreIn: (transaction: OrgTransaction) => ImportStore;
  readonly importUploads: ImportUploads;
  /** From CREWBOARD_IMPORT_MAX_BYTES. */
  readonly maxImportBytes: number;
  readonly repositoryReader: RepositoryReader;
}

export interface ImportRouteDeps extends ImportDeps {
  readonly writeDeps: WriteDeps;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly tracer: Tracer;
  /** The W3C trace ID of the current request, recorded on the import's event. */
  readonly traceId: () => string;
}

/** The media type of a git bundle. */
export const bundleContentType = 'application/x-git-bundle';

/** Registers the upload in a scope of its own, since runners send the same type elsewhere. */
export async function registerImportRoutes(
  app: FastifyInstance,
  deps: ImportRouteDeps,
): Promise<void> {
  await app.register((scope, _options, done) => {
    registerBundleImport(scope, deps);
    done();
  });
}

function registerBundleImport(app: FastifyInstance, deps: ImportRouteDeps): void {
  const folders = new WeakMap<FastifyRequest, string>();
  const uploadOf = acceptUploads(app, {
    contentType: bundleContentType,
    maxBytes: deps.maxImportBytes,
    folderOf: (request) => {
      const folder = folders.get(request);
      if (folder === undefined) {
        throw new Error('An upload arrived without being admitted.');
      }
      return folder;
    },
    tooLarge: {
      code: 'ImportTooLarge',
      detail: 'The bundle is larger than this server accepts, CREWBOARD_IMPORT_MAX_BYTES.',
    },
  });

  writeRoute(app, deps.writeDeps, {
    method: 'POST',
    url: '/v1/orgs/:org_id/projects/:project_id/imports/bundle',
    organization: 'path',
    summary: 'Imports a repository into the project, from a git bundle',
    description: `Send the file as ${bundleContentType}, made with \`git bundle create project.bundle HEAD main\`. Its HEAD, or its only branch, becomes the project's main with its whole history; other branches and tags are left out. A worker checks it after the answer: the project's import shows how that goes, and a failed import can be followed by another. A 503 carries Retry-After.`,
    tags: ['projects'],
    params: z.object({ org_id: z.string(), project_id: z.string() }),
    body: z.string().describe('The file, as raw bytes.'),
    bodyContentType: bundleContentType,
    bodyLimit: deps.maxImportBytes,
    streaming: true,
    response: {
      202: importAttemptSchema.describe(
        'The import has started. Crewboard-Event-Seq holds the seq of its repository.import_requested event.',
      ),
    },
    problems: {
      404: 'The organization has no such project',
      408: 'UploadStalled: the file stopped arriving.',
      409: 'ProjectNotImported: the project was not created to import a repository. RepositoryAlreadyReady: it has its repository. ImportInProgress: another import of it is running.',
      413: 'ImportTooLarge: the bundle is larger than the server accepts.',
      422: 'ImportRefused: the bundle cannot be imported; reason and detail say why. IdempotencyKeyReused: the key was already used for a different request.',
      503: 'ImportUploadsBusy: the organization is uploading another repository, or the server is taking as many as it may. Try again after Retry-After.',
    },
    // Before the body is read, so a large file is not sent for nothing.
    admit: async (request, reply, { orgId }) => {
      const projectId = ProjectId.parse(projectParam.parse(request.params).project_id);
      const signal = requestSignalOf(request);
      const project = projectId.ok
        ? await deps.repositoryReader.stateOf(orgId, projectId.value, signal)
        : undefined;
      if (project === undefined) {
        return sendProblem(reply, domainProblem(request, projectNotFound));
      }
      const upload = await deps.importUploads.begin(orgId);
      if (upload === undefined) {
        return sendProblem(
          reply.header('retry-after', uploadRetryAfterSeconds),
          serverProblem(
            request,
            'ImportUploadsBusy',
            'Another repository is being uploaded. Try again once it has arrived.',
          ),
        );
      }
      reply.raw.once('close', () => {
        upload.end();
      });
      folders.set(request, upload.folder);
      return undefined;
    },
    handler: async ({ request, params, context, transaction }) => {
      const upload = uploadOf(request);
      if (upload === undefined) {
        throw new Error('An import ran without its uploaded file.');
      }
      const projectId = ProjectId.parse(params.project_id);
      if (!projectId.ok) {
        return resultResponse(request, err(projectNotFound), { status: 202 });
      }
      const branch = await deps.importUploads.check(upload.path);
      if (!branch.ok) {
        return resultResponse(request, branch, { status: 202 });
      }
      const requested = await requestImport(
        {
          ...{ clock: deps.clock, ids: deps.ids, tracer: deps.tracer },
          store: deps.importStoreIn(transaction),
        },
        {
          ...{ orgId: context.orgId, projectId: projectId.value },
          ...{ source: 'bundle', bytes: upload.bytes },
          ...{ requestedBy: signedInUserOf(context), traceId: deps.traceId() },
        },
      );
      if (!requested.ok) {
        return resultResponse(request, requested, { status: 202 });
      }
      const { attempt, eventSeq } = requested.value;
      // Before the commit that tells the worker, so the file is there when it looks. If the commit
      // fails, nothing names the file, and the worker's sweep removes it.
      await deps.importUploads.handOver(upload.path, context.orgId, attempt.id);
      return resultResponse(
        request,
        map(requested, () => importAttemptBody(attempt)),
        { status: 202, headers: { [eventSeqHeader]: String(eventSeq) } },
      );
    },
  });
}

const projectParam = z.object({ project_id: z.string() });
