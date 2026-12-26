import { describe, expect, it } from 'vitest';
import type { ImportAttempt } from './api.ts';
import { isBeingSetUp } from './projects.ts';
import {
  checkBundleFile,
  importNotice,
  isWaitingForUpload,
  percentSent,
  phaseWords,
  refusalOfUpload,
  refusalOfUrl,
  setupLabel,
  sizeWords,
} from './repository-import.ts';

const attempt = (status: ImportAttempt['status']): ImportAttempt => ({
  ...{ id: 'example', status, phase: null, url: null, bytes: 1, reason: null, message: null },
  ...{ requested_at: '2027-01-15T08:00:00.000Z', ended_at: null },
});
const imported = (last: ImportAttempt | null, repositoryStatus: 'setting_up' | 'ready') => ({
  repository_status: repositoryStatus,
  import: { max_bytes: 1024, allowed_hosts: [], attempt: last },
});

describe('what an import leaves out', () => {
  const runner = (able: boolean | null) => ({ downloads_dependencies: able });

  it('says whether the organization’s runners install dependencies', () => {
    expect(importNotice([runner(false), runner(null)])).toContain('None of your runners can');
    expect(importNotice([runner(true), runner(null)])).toMatch(/Some of your runners .* others/);
    const all = importNotice([runner(true), runner(true)]);
    expect(all).toContain('Your runners install dependencies');
    expect(all).not.toContain('will fail');
  });

  it('claims nothing about runners it does not know', () => {
    for (const unknown of [undefined, []]) {
      expect(importNotice(unknown)).toContain('Runners that are set up for it install');
    }
  });
});

describe('a project without its repository', () => {
  it.each([
    [
      'one crewboard creates',
      { ...imported(null, 'setting_up'), import: null },
      'Setting up',
      true,
    ],
    ['one nobody has uploaded', imported(null, 'setting_up'), 'Not imported', false],
    ['a running import', imported(attempt('running'), 'setting_up'), 'Setting up', true],
    ['a failed import', imported(attempt('failed'), 'setting_up'), 'Import failed', false],
  ])(
    '%s says so, and is read again only if it changes by itself',
    (_case, project, label, polls) => {
      expect(setupLabel(project)).toBe(label);
      expect(isBeingSetUp(project)).toBe(polls);
      expect(isWaitingForUpload(project)).toBe(!polls);
    },
  );

  it('is not read again once the import has succeeded', () => {
    const project = imported(attempt('succeeded'), 'ready');
    expect(isBeingSetUp(project)).toBe(false);
    expect(isWaitingForUpload(project)).toBe(false);
  });
});

describe('checkBundleFile', () => {
  it('wants a file with something in it, up to the server’s limit', () => {
    expect(checkBundleFile(undefined, 10)).toBe('Choose the bundle file.');
    expect(checkBundleFile({ size: 0 }, 10)).toBe('This file is empty.');
    expect(checkBundleFile({ size: 10 }, 10)).toBeUndefined();
    expect(checkBundleFile({ size: 3 * 1024 * 1024 }, 1024 * 1024)).toBe(
      'This file is 3 MiB. The most this server accepts is 1 MiB.',
    );
  });
});

it('says sizes, shares and phases in words', () => {
  expect([sizeWords(1), sizeWords(2048), sizeWords(512 * 1024 * 1024)]).toEqual([
    '1 KiB',
    '2 KiB',
    '512 MiB',
  ]);
  expect([percentSent(0, 0), percentSent(1, 3), percentSent(3, 3)]).toEqual([0, 33, 100]);
  expect(phaseWords('checking')).toBe('Checking its commits and files.');
  expect(phaseWords('fetching')).toBe('Fetching it from its host.');
  expect(phaseWords(null)).toBe('Waiting for a worker.');
  expect(refusalOfUrl({ kind: 'refused', status: 422, detail: 'Example.' })).toBe('Example.');
  expect(refusalOfUrl({ kind: 'refused', status: 400, detail: 'Example.' })).toBe(
    'The address wasn’t accepted. Check it and try again.',
  );
  expect(refusalOfUpload({ kind: 'refused', status: 422, detail: 'Example.' })).toBe('Example.');
  expect(refusalOfUpload({ kind: 'refused', status: 422 })).toBe(
    'The file wasn’t accepted. Try again.',
  );
});
