// A person brings the repository a project starts from: uploaded as a git bundle (ADR 0051), or
// named by its https address, which only the worker ever connects to (ADR 0053).
import {
  projectNotFound,
  requestImport,
  type ImportStore,
  type RepositoryReader,
  type Tracer,
} from '@crewboard/app';
import type { OrgTransaction } from '@crewboard/db';
import {
  importHostRefusal,
  importRefused,
  maxRepositoryUrlLength,
  parseRepositoryUrl,
  type ImportedFrom,
} from '@crewboard/domain';
import { err, ok, ProjectId, type Clock, type IdGenerator, type ImportId } from '@crewboard/kernel';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  resultResponse,
  writeRoute,
  type WriteDeps,
  type WriteInput,
  type WriteResponse,
} from '../http/idempotency.ts';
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
  /** From CREWBOARD_IMPORT_ALLOWED_HOSTS; none means importing from an address is off. */
  readonly importHosts: readonly string[];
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
  registerUrlImport(app, deps);
}

const importParams = z.object({ org_id: z.string(), project_id: z.string() });

const importStarted = importAttemptSchema.describe(
  'The import has started. Crewboard-Event-Seq holds the seq of its repository.import_requested event.',
);

const conflict =
  'ProjectNotImported: the project was not created to import a repository. RepositoryAlreadyReady: it has its repository. ImportInProgress: another import of it is running.';

/** Records the attempt in the write's transaction. `handOver` runs before it commits. */
async function startImport(
  deps: ImportRouteDeps,
  { request, params, context, transaction }: WriteInput<unknown, z.output<typeof importParams>>,
  from: ImportedFrom,
  handOver: (importId: ImportId) => Promise<void> = () => Promise.resolve(),
): Promise<WriteResponse> {
  const success = { status: 202 };
  const projectId = ProjectId.parse(params.project_id);
  if (!projectId.ok) {
    return resultResponse(request, err(projectNotFound), success);
  }
  const requested = await requestImport(
    {
      ...{ clock: deps.clock, ids: deps.ids, tracer: deps.tracer },
      store: deps.importStoreIn(transaction),
    },
    {
      ...{ orgId: context.orgId, projectId: projectId.value, from },
      ...{ requestedBy: signedInUserOf(context), traceId: deps.traceId() },
    },
  );
  if (!requested.ok) {
    return resultResponse(request, requested, success);
  }
  const { attempt, eventSeq } = requested.value;
  await handOver(attempt.id);
  return resultResponse(request, ok(importAttemptBody(attempt)), {
    ...success,
    headers: { [eventSeqHeader]: String(eventSeq) },
  });
}

/** An address, taken apart. What is refused here is neither stored nor repeated in the answer. */
const repositoryUrl = z
  .string()
  .max(maxRepositoryUrlLength)
  .transform((text, context) => {
    const url = parseRepositoryUrl(text);
    if (!url.ok) {
      context.addIssue({ code: 'custom', message: url.error.message });
      return z.NEVER;
    }
    return url.value;
  })
  .describe(
    'The https address of a public repository, such as https://git.example.com/team/project.git. It cannot hold a username, password, port, query or fragment.',
  );

function registerUrlImport(app: FastifyInstance, deps: ImportRouteDeps): void {
  writeRoute(app, deps.writeDeps, {
    method: 'POST',
    url: '/v1/orgs/:org_id/projects/:project_id/imports/url',
    organization: 'path',
    summary: 'Imports a public repository into the project, from its https address',
    description:
      'Only hosts the operator allowed can be named: the project’s import lists them, and with none this is off. The branch the repository’s HEAD is on becomes the project’s main with its whole history; other branches and tags are left out. A worker connects to the host after the answer: the project’s import shows how that goes, and a failed import can be followed by another.',
    tags: ['projects'],
    params: importParams,
    body: z.object({ url: repositoryUrl }),
    response: { 202: importStarted },
    problems: {
      400: 'The address cannot be used, and errors says why. Or the Idempotency-Key is invalid, or Crewboard-Org-Id names another organization',
      404: 'The organization has no such project',
      409: conflict,
      422: 'ImportRefused: this server does not import from that host, or from any; reason and detail say why. IdempotencyKeyReused: the key was already used for a different request.',
    },
    handler: async (input) => {
      const { url } = input.body;
      const refusal = importHostRefusal(deps.importHosts, url);
      return refusal === undefined
        ? startImport(deps, input, { source: 'url', url, bytes: 0 })
        : resultResponse(input.request, err(importRefused(refusal)), { status: 202 });
    },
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
    params: importParams,
    body: z.string().describe('The file, as raw bytes.'),
    bodyContentType: bundleContentType,
    bodyLimit: deps.maxImportBytes,
    streaming: true,
    response: { 202: importStarted },
    problems: {
      404: 'The organization has no such project',
      408: 'UploadStalled: the file stopped arriving.',
      409: conflict,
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
    handler: async (input) => {
      const upload = uploadOf(input.request);
      if (upload === undefined) {
        throw new Error('An import ran without its uploaded file.');
      }
      const branch = await deps.importUploads.check(upload.path);
      if (!branch.ok) {
        return resultResponse(input.request, branch, { status: 202 });
      }
      // Before the commit that tells the worker, so the file is there when it looks. If the commit
      // fails, nothing names the file, and the worker's sweep removes it.
      return startImport(deps, input, { source: 'bundle', bytes: upload.bytes }, (importId) =>
        deps.importUploads.handOver(upload.path, input.context.orgId, importId),
      );
    },
  });
}

const projectParam = z.object({ project_id: z.string() });
