// Importing a repository a person already has into a project (ADRs 0051 and 0053). Each try is an attempt of its
// own, so a failed one can be followed by another. A project has at most one attempt running, and
// none once its repository is ready.
import {
  assertNever,
  err,
  ImportId,
  ok,
  type Clock,
  type DomainError,
  type IdGenerator,
  type OrgId,
  type ProjectId,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import type { ImportedFrom } from './import-url.ts';
import type { RepositoryOrigin } from './starting-point.ts';

/** Where an import's repository comes from. */
export const importSources = ['bundle', 'url'] as const satisfies readonly ImportedFrom['source'][];
export type ImportSource = ImportedFrom['source'];

/** What the worker is doing with a running import, in this order. A URL is fetched, a file unpacked. */
export const importPhases = ['queued', 'fetching', 'unpacking', 'checking', 'finishing'] as const;
export type ImportPhase = (typeof importPhases)[number];

/** The most files, and the most folders, `main` may hold: a tiny repository can list millions. */
export const maxImportedFiles = 250_000;
/** The most bytes the files of `main` may hold together, checked out: a tiny pack can unpack to more. */
export const maxImportedFilesBytes = 2 * 1024 * 1024 * 1024;

/**
 * How long an attempt may run before another may replace it. An attempt ends by itself long before,
 * unless its workflow is gone, as after a restore from a backup.
 */
export const importLifetimeMs = 2 * 60 * 60 * 1000;

/** The command that makes a bundle crewboard can import. */
const makeBundle = '`git bundle create project.bundle HEAD main`';

/** Why an import failed, as stored, each with what a person is told. */
const failureTexts = {
  not_a_bundle: `This file is not a git bundle. Make one with ${makeBundle}.`,
  no_default_branch: `This bundle doesn’t say which branch is the default. Make it again with ${makeBundle}.`,
  incomplete_history: `This bundle holds only part of the history. Make it again with ${makeBundle}.`,
  shallow_history:
    'This repository comes from a shallow clone, so part of its history is missing. Run `git fetch --unshallow` there, then import it again.',
  unsupported_object_format:
    'This repository uses SHA-256 commit IDs. crewboard supports only SHA-1, git’s default.',
  damaged: 'git found a damaged or unsafe object in this repository.',
  too_large: 'This repository is larger than this server accepts.',
  too_many_files: `This repository’s default branch has more than ${maxImportedFiles.toLocaleString('en-US')} files or folders.`,
  files_too_large: 'The files on this repository’s default branch take more than 2 GiB in total.',
  url_imports_off: 'This server imports git bundles only, not addresses.',
  host_not_allowed:
    'This server doesn’t import from that host. An operator can add it to CREWBOARD_IMPORT_ALLOWED_HOSTS.',
  host_not_found: 'The host’s name could not be looked up. Check the address, then try again.',
  address_not_allowed:
    'The host’s name leads to an address outside the public internet, which crewboard never connects to.',
  host_unreachable:
    'No secure connection to the host could be made, or it was too slow or broke off. Try again later.',
  redirected:
    'The host redirects this address to another one, which crewboard doesn’t follow. Use the repository’s exact clone address, which often ends in .git.',
  repository_unavailable:
    'The host has no public repository at this address. Check that it can be cloned without signing in.',
  empty_repository: 'There is no git repository with commits at this address.',
  timed_out: 'The import took longer than this server allows.',
  replaced: 'This attempt stopped without finishing, and a new one replaced it.',
  server_fault: 'Something went wrong on the server. Try again.',
} as const;
export type ImportFailureReason = keyof typeof failureTexts;

// Safe: Object.keys of the table above lists exactly its keys.
export const importFailureReasons = Object.keys(failureTexts) as readonly ImportFailureReason[];

/** What a person is told about why an import failed. */
export function importFailureText(reason: ImportFailureReason): string {
  return failureTexts[reason];
}

type ImportBase = ImportedFrom & {
  readonly id: ImportId;
  readonly orgId: OrgId;
  readonly projectId: ProjectId;
  readonly requestedBy: UserId;
  readonly requestedAtEpochMs: number;
};

export type RunningImport = ImportBase & {
  readonly status: 'running';
  readonly phase: ImportPhase;
  /** From then on, another attempt may replace this one. */
  readonly expiresAtEpochMs: number;
};

export type SucceededImport = ImportBase & {
  readonly status: 'succeeded';
  readonly endedAtEpochMs: number;
};

export type FailedImport = ImportBase & {
  readonly status: 'failed';
  readonly reason: ImportFailureReason;
  readonly endedAtEpochMs: number;
};

export type RepositoryImport = RunningImport | SucceededImport | FailedImport;

interface ImportEventOf<Type extends string, Payload> {
  readonly type: Type;
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  /** IDs and codes only (ADR 0009). */
  readonly payload: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly importId: ImportId;
  } & Payload;
}

export type ImportRequested = ImportEventOf<
  'ImportRequested',
  { readonly source: ImportSource; readonly requestedBy: UserId }
>;
export type ImportFailed = ImportEventOf<'ImportFailed', { readonly reason: ImportFailureReason }>;

/** What cannot be imported, and why, in words for the person who tried. Never holds an address. */
export interface ImportRefused extends DomainError<'ImportRefused'> {
  readonly reason: ImportFailureReason;
}

/** Another import of the project is still running (HTTP 409). */
export type ImportInProgress = DomainError<'ImportInProgress'>;
/** The project's repository is ready, so nothing can be imported over it (HTTP 409). */
export type RepositoryAlreadyReady = DomainError<'RepositoryAlreadyReady'>;
/** The project was not created to be imported: crewboard makes its repository (HTTP 409). */
export type ProjectNotImported = DomainError<'ProjectNotImported'>;

export function importRefused(reason: ImportFailureReason): ImportRefused {
  return { code: 'ImportRefused', message: importFailureText(reason), reason };
}

/** What a git bundle says about itself, as its header lists it. */
export interface BundleContents {
  readonly capabilities: readonly string[];
  readonly prerequisites: readonly string[];
  readonly refs: readonly { readonly commit: string; readonly ref: string }[];
}

/** A branch name git takes as one, with nothing in it that a refspec would read as more. */
// eslint-disable-next-line no-control-regex -- a ref name holds no control character
const branchRef = /^refs\/heads\/[^\u0000-\u0020\u007F~^:?*[\\]+$/;

/**
 * The ref of a bundle that becomes the project's `main`: its HEAD, or its only branch when it has no
 * HEAD. With several branches and no HEAD nothing says which one it is, and crewboard does not guess.
 * `undefined` stands for a file that is no bundle.
 */
export function defaultBranchOf(bundle: BundleContents | undefined): Result<string, ImportRefused> {
  if (bundle === undefined) {
    return err(importRefused('not_a_bundle'));
  }
  const formats = bundle.capabilities.filter((name) => name.startsWith('object-format='));
  if (formats.some((format) => format !== 'object-format=sha1')) {
    return err(importRefused('unsupported_object_format'));
  }
  const isFiltered = bundle.capabilities.some((name) => name.startsWith('filter='));
  if (isFiltered || bundle.prerequisites.length > 0) {
    return err(importRefused('incomplete_history'));
  }
  if (bundle.refs.some(({ ref }) => ref === 'HEAD')) {
    return ok('HEAD');
  }
  const branches = bundle.refs.map(({ ref }) => ref).filter((ref) => branchRef.test(ref));
  const [only, ...others] = branches;
  return only === undefined || others.length > 0
    ? err(importRefused('no_default_branch'))
    : ok(only);
}

/** What storage knows of the project an import is for, read while holding the project's lock. */
export interface ImportableProject {
  readonly origin: RepositoryOrigin;
  readonly isRepositoryReady: boolean;
  readonly running: RunningImport | undefined;
}

/** A failed attempt and its event. */
export interface ImportFailure {
  readonly attempt: FailedImport;
  readonly event: ImportFailed;
}

/** A new attempt and its event, and the one it replaces, written in one transaction. */
export interface ImportDecision {
  readonly attempt: RunningImport;
  readonly event: ImportRequested;
  readonly replaced: ImportFailure | undefined;
}

/** Where the repository comes from, without the rest of what `from` holds. */
function sourceOf(from: ImportedFrom): ImportedFrom {
  const { bytes } = from;
  return from.source === 'url'
    ? { source: from.source, url: from.url, bytes }
    : { source: from.source, bytes };
}

/** What of a running attempt stays once it has ended. */
function lasting(attempt: RunningImport): ImportBase {
  const { id, orgId, projectId, requestedBy, requestedAtEpochMs } = attempt;
  return { ...sourceOf(attempt), id, orgId, projectId, requestedBy, requestedAtEpochMs };
}

/** Ends a running attempt as failed. */
export function decideImportFailed(
  deps: { readonly clock: Clock },
  attempt: RunningImport,
  reason: ImportFailureReason,
): ImportFailure {
  const now = deps.clock.nowEpochMs();
  const { orgId, projectId, id: importId } = attempt;
  return {
    attempt: { ...lasting(attempt), status: 'failed', reason, endedAtEpochMs: now },
    event: {
      type: 'ImportFailed',
      version: 1,
      occurredAtEpochMs: now,
      payload: { orgId, projectId, importId, reason },
    },
  };
}

/**
 * Ends a running attempt as succeeded. It has no event of its own: `repository.ready`, recorded with
 * it, says the project can be worked on.
 */
export function decideImportSucceeded(
  deps: { readonly clock: Clock },
  attempt: RunningImport,
): SucceededImport {
  return { ...lasting(attempt), status: 'succeeded', endedAtEpochMs: deps.clock.nowEpochMs() };
}

/** Decides whether a person may import into the project now, and what that writes. */
export function decideImport(
  deps: { readonly clock: Clock; readonly ids: IdGenerator },
  project: ImportableProject,
  input: {
    readonly orgId: OrgId;
    readonly projectId: ProjectId;
    readonly from: ImportedFrom;
    readonly requestedBy: UserId;
  },
): Result<ImportDecision, ImportInProgress | RepositoryAlreadyReady | ProjectNotImported> {
  if (project.origin.kind !== 'import') {
    return err({
      code: 'ProjectNotImported',
      message: 'This project was not created to import a repository. Create one that is.',
    });
  }
  if (project.isRepositoryReady) {
    return err({
      code: 'RepositoryAlreadyReady',
      message: 'This project already has its repository.',
    });
  }
  const now = deps.clock.nowEpochMs();
  const { running } = project;
  if (running !== undefined && now < running.expiresAtEpochMs) {
    return err({
      code: 'ImportInProgress',
      message: 'This project’s import is still running. Wait for it to end.',
    });
  }
  const id = ImportId.generate(deps.ids);
  const { orgId, projectId, from, requestedBy } = input;
  return ok({
    attempt: {
      ...sourceOf(from),
      ...{ id, orgId, projectId, requestedBy },
      status: 'running',
      phase: 'queued',
      requestedAtEpochMs: now,
      expiresAtEpochMs: now + importLifetimeMs,
    },
    event: {
      type: 'ImportRequested',
      version: 1,
      occurredAtEpochMs: now,
      payload: { orgId, projectId, importId: id, source: from.source, requestedBy },
    },
    replaced: running === undefined ? undefined : decideImportFailed(deps, running, 'replaced'),
  });
}

/** An imported repository, as the worker found it, to compare with the limits. */
export type ImportMeasure =
  | { readonly kind: 'pack'; readonly bytes: number; readonly maxBytes: number }
  | {
      readonly kind: 'files';
      readonly files: number;
      readonly folders: number;
      readonly bytes: number;
    };

/** Why a repository of that size cannot be imported, or undefined if it can. */
export function importLimitReached(measure: ImportMeasure): ImportFailureReason | undefined {
  switch (measure.kind) {
    case 'pack':
      return measure.bytes > measure.maxBytes ? 'too_large' : undefined;
    case 'files':
      if (Math.max(measure.files, measure.folders) > maxImportedFiles) {
        return 'too_many_files';
      }
      return measure.bytes > maxImportedFilesBytes ? 'files_too_large' : undefined;
    default:
      return assertNever(measure);
  }
}
