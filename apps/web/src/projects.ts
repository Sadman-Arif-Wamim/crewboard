import { queryOptions } from '@tanstack/react-query';
import type { Api, Project, Refusal } from './api.ts';
import { isWaitingForUpload } from './repository-import.ts';

/** How often the project list is read again while crewboard is setting up a repository. */
export const settingUpRefetchMs = 3_000;

export function projectsQueryKey(organizationId: string) {
  return ['projects', organizationId] as const;
}

/**
 * The organization's projects. While crewboard is setting any repository up, the list is read
 * again every few seconds, so "Setting up" turns into the project without a reload. A project that
 * waits for a person to upload its repository changes only when they do.
 */
export function projectsQuery(api: Api, organizationId: string) {
  return queryOptions({
    queryKey: projectsQueryKey(organizationId),
    queryFn: () => api.projects(organizationId),
    refetchInterval: (query) =>
      query.state.data?.some(isBeingSetUp) === true ? settingUpRefetchMs : false,
  });
}

/** The seeds a project can start from. They change only with a new server version. */
export function seedsQuery(api: Api) {
  return queryOptions({ queryKey: ['seeds'], queryFn: () => api.seeds(), staleTime: Infinity });
}

export function isSettingUp(project: Pick<Project, 'repository_status'>): boolean {
  return project.repository_status === 'setting_up';
}

/** crewboard is working on the repository, so it changes without anybody doing anything. */
export function isBeingSetUp(project: Pick<Project, 'repository_status' | 'import'>): boolean {
  return isSettingUp(project) && !isWaitingForUpload(project);
}

// The server's rules, repeated as hints so most mistakes show before sending. The server
// still decides, and its answer is shown the same way.
export const maxProjectNameLength = 200;
const projectKeyPattern = /^[A-Z][A-Z0-9]{1,9}$/;
export const projectKeyHint = '2 to 10 letters and digits, starting with a letter.';

/** A key to offer for a project name: the initials of several words, or the single word. */
export function suggestProjectKey(name: string): string {
  const words = name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((word) => word !== '');
  const letters = words.length > 1 ? words.map((word) => word[0]).join('') : (words[0] ?? '');
  const key = letters.replace(/^[0-9]+/, '').slice(0, 10);
  return projectKeyPattern.test(key) ? key : '';
}

/** A key as the server stores it: trimmed and uppercased. */
export function normalizeProjectKey(key: string): string {
  return key.trim().replace(/[a-z]/g, (letter) => letter.toUpperCase());
}

export type ProjectField = 'name' | 'key';
export type ProjectFieldErrors = Partial<Record<ProjectField, string>>;

/** What is wrong with the name and key before sending, if anything. */
export function checkProject(input: {
  readonly name: string;
  readonly key: string;
}): ProjectFieldErrors {
  const errors: Partial<Record<ProjectField, string>> = {};
  const nameLength = Array.from(input.name.trim()).length;
  if (nameLength === 0) {
    errors.name = 'Enter a name.';
  } else if (nameLength > maxProjectNameLength) {
    errors.name = `Use at most ${String(maxProjectNameLength)} characters.`;
  }
  if (!projectKeyPattern.test(normalizeProjectKey(input.key))) {
    errors.key = `Use ${projectKeyHint}`;
  }
  return errors;
}

/**
 * Where to show a refused create: on the field it is about, or, when it is about none, in a
 * message for the whole form.
 */
export function refusalOfCreate(
  refusal: Refusal,
): { readonly field: ProjectField; readonly message: string } | { readonly message: string } {
  if (refusal.code === 'ProjectKeyTaken') {
    return { field: 'key', message: 'Another project already uses this key. Choose another.' };
  }
  if (refusal.code === 'InvalidProjectKey') {
    return { field: 'key', message: refusal.detail ?? `Use ${projectKeyHint}` };
  }
  if (refusal.code === 'InvalidName') {
    return { field: 'name', message: refusal.detail ?? 'Enter a valid name.' };
  }
  return { message: refusal.detail ?? 'The project couldn’t be created. Try again.' };
}
