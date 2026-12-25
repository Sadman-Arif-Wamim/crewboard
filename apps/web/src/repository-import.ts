import type { ImportAttempt, Project, Refusal } from './api.ts';

/** What crewboard leaves out of every imported repository. */
export const importNotice =
  'Submodules and Git LFS files are kept as they are and are not downloaded. This project’s dependencies are not installed, so tests that need them will fail.';

/** The command that makes the file to upload. */
export const bundleCommand = 'git bundle create project.bundle HEAD main';

/** An imported project that has no repository, and no import under way that would bring one. */
export function isWaitingForUpload(
  project: Pick<Project, 'repository_status' | 'import'>,
): boolean {
  return (
    project.repository_status === 'setting_up' &&
    project.import !== null &&
    project.import.attempt?.status !== 'running'
  );
}

/** What a project without its repository says beside its name. */
export function setupLabel(project: Pick<Project, 'repository_status' | 'import'>): string {
  if (!isWaitingForUpload(project)) {
    return 'Setting up';
  }
  return project.import?.attempt?.status === 'failed' ? 'Import failed' : 'Not imported';
}

/** What a running import is doing, in words. */
export function phaseWords(phase: ImportAttempt['phase']): string {
  switch (phase) {
    case 'fetching':
      return 'Fetching it from its host.';
    case 'unpacking':
      return 'Unpacking the file.';
    case 'checking':
      return 'Checking its commits and files.';
    case 'finishing':
      return 'Nearly done.';
    case 'queued':
    case null:
    default:
      return 'Waiting for a worker.';
  }
}

/** A size as people say it, such as 512 MiB. */
export function sizeWords(bytes: number): string {
  const kib = 1024;
  if (bytes < kib * kib) {
    return `${String(Math.max(1, Math.round(bytes / kib)))} KiB`;
  }
  return `${String(Math.round(bytes / (kib * kib)))} MiB`;
}

/** Why a file cannot be sent, in words; undefined when it can. */
export function checkBundleFile(
  file: { readonly size: number } | undefined,
  maxBytes: number,
): string | undefined {
  if (file === undefined) {
    return 'Choose the bundle file.';
  }
  if (file.size === 0) {
    return 'This file is empty.';
  }
  return file.size > maxBytes
    ? `This file is ${sizeWords(file.size)}. The most this server accepts is ${sizeWords(maxBytes)}.`
    : undefined;
}

/** How much has arrived, as a whole percentage. */
export function percentSent(sent: number, total: number): number {
  return total === 0 ? 0 : Math.min(100, Math.floor((sent / total) * 100));
}

/** Why the server did not take an upload. Its own words already say what to do. */
export function refusalOfUpload(refusal: Refusal): string {
  return refusal.detail ?? 'The file wasn’t accepted. Try again.';
}

/** Why the server did not take an address. A 400 only says that something is wrong with it. */
export function refusalOfUrl(refusal: Refusal): string {
  return refusal.status === 400 || refusal.detail === undefined
    ? 'The address wasn’t accepted. Check it and try again.'
    : refusal.detail;
}

/** Where a project's main branch downloads from. */
export function projectBundleUrl(organizationId: string, projectId: string): string {
  return `/v1/orgs/${organizationId}/projects/${projectId}/bundle`;
}

/** Where the work of a run downloads from. */
export function runBundleUrl(organizationId: string, runId: string): string {
  return `/v1/orgs/${organizationId}/runs/${runId}/bundle`;
}
