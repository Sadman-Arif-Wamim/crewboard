// The activities that import a repository (ADRs 0051 and 0053): prepare it, then record how that ended.
import {
  failImport,
  finishImport,
  readImportSource,
  reportImportPhase,
  type EndedImport,
  type ImportEnd,
  type Tracer,
} from '@crewboard/app';
import {
  importStoreIn,
  repositoryStoreIn,
  withOrgTransaction,
  type EventStore,
  type OrgTransaction,
  type TransactionPool,
} from '@crewboard/db';
import type {
  CommitId,
  ImportedFrom,
  ImportFailureReason,
  ImportPhase,
  ImportRefused,
} from '@crewboard/domain';
import type { Clock, Result } from '@crewboard/kernel';
import { ApplicationFailure, Context } from '@temporalio/activity';
import type { Limiter } from '../limiter.ts';
import {
  ImportFilesMissing,
  type ImportTarget,
  type OnPhase,
} from '../repositories/import-repository.ts';

/** The type of the failure that carries, as its one detail, why the import cannot succeed. */
export const importRefusedType = 'ImportRefused';

const heartbeatEveryMs = 10_000;

/** What the activities do to files; import-repository.ts does it for real. */
export interface ImportFiles {
  readonly prepare: (
    target: ImportTarget,
    from: ImportedFrom,
    onPhase: OnPhase,
    signal: AbortSignal,
  ) => Promise<Result<CommitId, ImportRefused>>;
  readonly place: (target: ImportTarget) => Promise<void>;
  readonly removeUnrecorded: (target: ImportTarget) => Promise<void>;
  readonly discard: (target: ImportTarget) => Promise<void>;
}

/** What the activities record, each in one transaction of the import's organization. */
export interface ImportSteps {
  /**
   * Where the repository comes from; undefined when the attempt has ended. The activity reads it
   * from Postgres, so that no address is ever in Temporal's history.
   */
  readonly sourceOf: (
    target: ImportTarget,
    signal: AbortSignal,
  ) => Promise<ImportedFrom | undefined>;
  /** False when the attempt has ended. */
  readonly report: (
    target: ImportTarget,
    progress: { readonly phase: ImportPhase; readonly receivedBytes?: number },
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly finish: (
    input: EndedImport & { readonly commit: string },
    place: () => Promise<void>,
    signal: AbortSignal,
  ) => Promise<ImportEnd>;
  readonly fail: (
    input: EndedImport & { readonly reason: ImportFailureReason },
    removeRepository: () => Promise<void>,
    signal: AbortSignal,
  ) => Promise<ImportEnd>;
}

/** Records imports through Postgres, as the worker does. */
export function importStepsInPostgres(deps: {
  readonly pool: TransactionPool;
  readonly eventStore: EventStore;
  readonly clock: Clock;
  readonly tracer: Tracer;
}): ImportSteps {
  const { clock, tracer } = deps;
  const inOrg = <T>(
    { orgId }: Pick<ImportTarget, 'orgId'>,
    signal: AbortSignal,
    work: (transaction: OrgTransaction) => Promise<T>,
  ) => withOrgTransaction(deps.pool, orgId, work, { signal });
  const ended = (
    result: Result<ImportEnd, { readonly message: string; readonly code: string }>,
  ) => {
    if (!result.ok) {
      throw ApplicationFailure.nonRetryable(result.error.message, result.error.code);
    }
    return result.value;
  };
  const storesIn = (transaction: OrgTransaction) => ({
    ...{ clock, tracer },
    store: importStoreIn(transaction, deps.eventStore),
    repositories: repositoryStoreIn(transaction, deps.eventStore),
  });
  return {
    sourceOf: ({ orgId, importId }, signal) =>
      inOrg({ orgId }, signal, (transaction) => readImportSource(storesIn(transaction), importId)),
    report: ({ orgId, importId }, progress, signal) =>
      inOrg({ orgId }, signal, (transaction) =>
        reportImportPhase(storesIn(transaction), { importId, ...progress }),
      ),
    finish: async (input, place, signal) =>
      ended(await inOrg(input, signal, (at) => finishImport(storesIn(at), input, place))),
    fail: async (input, removeRepository, signal) =>
      ended(await inOrg(input, signal, (at) => failImport(storesIn(at), input, removeRepository))),
  };
}

export interface ImportActivityDeps {
  readonly files: ImportFiles;
  readonly steps: ImportSteps;
  /** How many imports this worker prepares at once; the others wait. */
  readonly limiter: Limiter;
  /** How long preparing one may take, not counting the wait. */
  readonly timeoutMs: number;
}

function refuse(reason: ImportFailureReason, message: string): ApplicationFailure {
  return ApplicationFailure.create({
    ...{ type: importRefusedType, nonRetryable: true },
    ...{ message, details: [reason] },
  });
}

/**
 * What retrying cannot fix is thrown as a non-retryable failure that names its reason. Anything
 * else, such as Postgres being away, is retried.
 */
export function createImportActivities(deps: ImportActivityDeps) {
  return {
    /** Receives, checks and prepares the repository. Returns the commit of `main`. */
    prepareRepositoryImport: async (request: EndedImport): Promise<string> => {
      const context = Context.current();
      const cancelled = context.cancellationSignal;
      // Heartbeats let Temporal notice a lost worker, and deliver cancellation.
      const heartbeat = setInterval(() => {
        context.heartbeat();
      }, heartbeatEveryMs);
      try {
        return await deps.limiter.run(async () => {
          const timeout = AbortSignal.timeout(deps.timeoutMs);
          const signal = AbortSignal.any([cancelled, timeout]);
          const ended = () =>
            refuse('replaced', 'The import has ended; another attempt may have replaced it.');
          const report: OnPhase = async (phase, receivedBytes) => {
            const progress = { phase, ...(receivedBytes === undefined ? {} : { receivedBytes }) };
            if (!(await deps.steps.report(request, progress, signal))) {
              throw ended();
            }
          };
          try {
            const from = await deps.steps.sourceOf(request, signal);
            if (from === undefined) {
              throw ended();
            }
            const prepared = await deps.files.prepare(request, from, report, signal);
            if (!prepared.ok) {
              throw refuse(prepared.error.reason, prepared.error.message);
            }
            return prepared.value;
          } catch (error) {
            if (timeout.aborted && !cancelled.aborted) {
              throw refuse('timed_out', 'The import ran past CREWBOARD_IMPORT_TIMEOUT_MS.');
            }
            throw error instanceof ImportFilesMissing
              ? refuse('server_fault', error.message)
              : error;
          }
        }, cancelled);
      } finally {
        clearInterval(heartbeat);
      }
    },

    /** Puts the repository in place and records `repository.ready`, unless the attempt has ended. */
    finishRepositoryImport: async (
      request: EndedImport & { readonly commit: string },
    ): Promise<ImportEnd> => {
      const { cancellationSignal, log } = Context.current();
      try {
        const place = () => deps.files.place(request);
        const end = await deps.steps.finish(request, place, cancellationSignal);
        log.info('repository import finished', { ...fieldsOf(request), end });
        return end;
      } catch (error) {
        throw error instanceof ImportFilesMissing ? refuse('server_fault', error.message) : error;
      }
    },

    /** Records why the import failed, and leaves no repository behind. */
    failRepositoryImport: async (
      request: EndedImport & { readonly reason: ImportFailureReason },
    ): Promise<ImportEnd> => {
      const { cancellationSignal, log } = Context.current();
      const remove = () => deps.files.removeUnrecorded(request);
      const end = await deps.steps.fail(request, remove, cancellationSignal);
      // Operators alert on the reason server_fault; the others are the person's to fix.
      log.warn('repository import failed', { ...fieldsOf(request), reason: request.reason, end });
      return end;
    },

    /** Removes the upload and the scratch folder of an import that has ended. */
    discardRepositoryImport: (request: EndedImport): Promise<void> => deps.files.discard(request),
  };
}

function fieldsOf(request: EndedImport) {
  const { orgId, projectId, importId } = request;
  return { org_id: orgId, project_id: projectId, import_id: importId };
}

export type ImportActivities = ReturnType<typeof createImportActivities>;
