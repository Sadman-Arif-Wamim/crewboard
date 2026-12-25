import { OrgId, ProjectId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import type { ImportedFrom } from './import-url.ts';
import {
  decideImport,
  decideImportFailed,
  decideImportSucceeded,
  defaultBranchOf,
  importFailureReasons,
  importFailureText,
  importLifetimeMs,
  importLimitReached,
  maxImportedFiles,
  maxImportedFilesBytes,
  type ImportableProject,
} from './repository-import.ts';

const startEpochMs = 1_800_000_000_000;
const clock = createManualClock({ startEpochMs });
const ids = createSeededIdGenerator(clock, createSeededRandom(51));
const orgId = OrgId.generate(ids);
const projectId = ProjectId.generate(ids);
const requestedBy = UserId.generate(ids);
const from = { source: 'bundle', bytes: 1_024 } as const;
const input = { orgId, projectId, requestedBy };
const waiting: ImportableProject = {
  origin: { kind: 'import' },
  isRepositoryReady: false,
  running: undefined,
};

function request(
  project: ImportableProject = waiting,
  nowEpochMs = startEpochMs,
  source: ImportedFrom = from,
) {
  const deps = { clock: { nowEpochMs: () => nowEpochMs }, ids };
  return decideImport(deps, project, { ...input, from: source });
}

function aRunningImport(source: ImportedFrom = from) {
  const decided = request(waiting, startEpochMs, source);
  if (!decided.ok) {
    throw new Error('Expected the import to be allowed.');
  }
  return decided.value.attempt;
}

describe('decideImport', () => {
  it('starts an attempt that waits for the worker, with an event of IDs only', () => {
    const decided = request();
    const id = decided.ok ? decided.value.attempt.id : undefined;

    expect(decided).toEqual({
      ok: true,
      value: {
        attempt: {
          ...input,
          ...from,
          id,
          status: 'running',
          phase: 'queued',
          requestedAtEpochMs: startEpochMs,
          expiresAtEpochMs: startEpochMs + importLifetimeMs,
        },
        event: {
          type: 'ImportRequested',
          version: 1,
          occurredAtEpochMs: startEpochMs,
          payload: { orgId, projectId, importId: id, source: 'bundle', requestedBy },
        },
        replaced: undefined,
      },
    });
  });

  it.each([
    ['a project crewboard fills', { ...waiting, origin: { kind: 'empty' } }, 'ProjectNotImported'],
    [
      'a project with its repository',
      { ...waiting, isRepositoryReady: true },
      'RepositoryAlreadyReady',
    ],
  ] as const)('refuses %s', (_name, project, code) => {
    expect(request(project)).toMatchObject({ ok: false, error: { code } });
  });

  it('refuses a second attempt until the running one has expired, then replaces it', () => {
    const running = aRunningImport();
    const project = { ...waiting, running };

    expect(request(project, running.expiresAtEpochMs - 1)).toMatchObject({
      ok: false,
      error: { code: 'ImportInProgress' },
    });
    const replacing = request(project, running.expiresAtEpochMs);
    expect(replacing).toMatchObject({
      ok: true,
      value: {
        attempt: { status: 'running' },
        replaced: {
          attempt: { id: running.id, status: 'failed', reason: 'replaced' },
          event: { type: 'ImportFailed', payload: { importId: running.id, reason: 'replaced' } },
        },
      },
    });
  });
});

describe('ending an import', () => {
  const later = { clock: { nowEpochMs: () => startEpochMs + 5_000 } };

  it('keeps what was asked for, and drops what only a running attempt has', () => {
    const running = aRunningImport();
    const base = { ...input, ...from, id: running.id, requestedAtEpochMs: startEpochMs };
    const endedAtEpochMs = startEpochMs + 5_000;

    expect(decideImportSucceeded(later, running)).toEqual({
      ...base,
      status: 'succeeded',
      endedAtEpochMs,
    });
    expect(decideImportFailed(later, running, 'damaged')).toEqual({
      attempt: { ...base, status: 'failed', reason: 'damaged', endedAtEpochMs },
      event: {
        type: 'ImportFailed',
        version: 1,
        occurredAtEpochMs: endedAtEpochMs,
        payload: { orgId, projectId, importId: running.id, reason: 'damaged' },
      },
    });
  });
});

describe('an import from a URL', () => {
  const url = { host: 'git.example.com', path: '/team/project.git' };

  it('keeps the address on the attempt, and out of every event', () => {
    const decided = request(waiting, startEpochMs, { source: 'url', url, bytes: 0 });
    if (!decided.ok) {
      throw new Error('Expected the import to be allowed.');
    }
    const { attempt, event } = decided.value;
    expect(attempt).toMatchObject({ source: 'url', url, bytes: 0, phase: 'queued' });
    expect(event.payload.source).toBe('url');
    const failure = decideImportFailed({ clock }, attempt, 'host_unreachable');
    expect(failure.attempt).toMatchObject({ source: 'url', url, reason: 'host_unreachable' });
    expect(decideImportSucceeded({ clock }, attempt)).toMatchObject({ source: 'url', url });
    expect(JSON.stringify([event, failure.event])).not.toContain('example.com');
  });
});

describe('defaultBranchOf', () => {
  const commit = '1'.repeat(40);
  const bundle = (refs: readonly string[], more = {}) => ({
    capabilities: [],
    prerequisites: [],
    refs: refs.map((ref) => ({ commit, ref })),
    ...more,
  });

  it.each([
    ['HEAD, whatever else there is', ['refs/heads/a', 'refs/heads/b', 'HEAD'], 'HEAD'],
    ['HEAD alone', ['HEAD'], 'HEAD'],
    [
      'the only branch when there is no HEAD',
      ['refs/tags/v1', 'refs/heads/trunk'],
      'refs/heads/trunk',
    ],
  ])('takes %s', (_name, refs, ref) => {
    expect(defaultBranchOf(bundle(refs))).toEqual({ ok: true, value: ref });
  });

  it('takes a version 3 bundle of SHA-1 objects', () => {
    const capabilities = ['object-format=sha1'];
    expect(defaultBranchOf(bundle(['HEAD'], { capabilities }))).toEqual({
      ok: true,
      value: 'HEAD',
    });
  });

  it.each([
    ['a file that is no bundle', undefined, 'not_a_bundle'],
    [
      'several branches and no HEAD',
      bundle(['refs/heads/main', 'refs/heads/a']),
      'no_default_branch',
    ],
    ['tags alone', bundle(['refs/tags/v1']), 'no_default_branch'],
    [
      'a branch name a refspec would read as two',
      bundle(['refs/heads/a:refs/heads/b']),
      'no_default_branch',
    ],
    ['a branch name with a wildcard', bundle(['refs/heads/*']), 'no_default_branch'],
    [
      'commits it does not hold',
      bundle(['HEAD'], { prerequisites: [commit] }),
      'incomplete_history',
    ],
    [
      'files it leaves out',
      bundle(['HEAD'], { capabilities: ['filter=blob:none'] }),
      'incomplete_history',
    ],
    [
      'SHA-256 objects',
      bundle(['HEAD'], { capabilities: ['object-format=sha256'] }),
      'unsupported_object_format',
    ],
  ] as const)('refuses %s, in words', (_name, contents, reason) => {
    expect(defaultBranchOf(contents)).toEqual({
      ok: false,
      error: { code: 'ImportRefused', reason, message: importFailureText(reason) },
    });
  });
});

describe('importLimitReached', () => {
  it.each([
    ['pack at the limit', { kind: 'pack', bytes: 10, maxBytes: 10 }, undefined],
    ['pack over the limit', { kind: 'pack', bytes: 11, maxBytes: 10 }, 'too_large'],
    [
      'files at both limits',
      { kind: 'files', folders: 0, files: maxImportedFiles, bytes: maxImportedFilesBytes },
      undefined,
    ],
    [
      'one file too many',
      { kind: 'files', folders: 0, files: maxImportedFiles + 1, bytes: 0 },
      'too_many_files',
    ],
    [
      'one folder too many',
      { kind: 'files', files: 0, folders: maxImportedFiles + 1, bytes: 0 },
      'too_many_files',
    ],
    [
      'one byte too many',
      { kind: 'files', folders: 0, files: 1, bytes: maxImportedFilesBytes + 1 },
      'files_too_large',
    ],
  ] as const)('judges %s', (_name, measure, expected) => {
    expect(importLimitReached(measure)).toBe(expected);
  });
});

describe('importFailureText', () => {
  it('says every reason in a sentence of its own', () => {
    const texts = importFailureReasons.map(importFailureText);
    expect(new Set(texts).size).toBe(importFailureReasons.length);
    for (const text of texts) {
      expect(text).toMatch(/^[A-Zg].+\.$/);
    }
    expect(importFailureText('too_many_files')).toContain('250,000 files or folders');
  });
});
