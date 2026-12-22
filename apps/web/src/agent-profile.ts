// Which engines may fill each role (ADR 0043), as the Agents page shows and edits it. Engine names
// come from runners and admins: untrusted, so they are only ever shown as text.
import { queryOptions } from '@tanstack/react-query';
import type { AgentProfile, Api, Refusal, Runner } from './api.ts';

export const agentRoles = ['planner', 'builder', 'qa'] as const;
export type AgentRole = (typeof agentRoles)[number];
export type RoleEngines = Readonly<Record<AgentRole, readonly string[]>>;

/** Each role's name, and what it does. */
export const roleWords = {
  planner: { name: 'Planner', does: 'Splits a brief into tickets.' },
  builder: { name: 'Builder', does: 'Builds a ticket.' },
  qa: { name: 'QA', does: 'Checks a build.' },
} as const satisfies Record<AgentRole, { readonly name: string; readonly does: string }>;

export function agentProfileQueryKey(organizationId: string) {
  return ['agent-profile', organizationId] as const;
}

export function agentProfileQuery(api: Api, organizationId: string) {
  return queryOptions({
    queryKey: agentProfileQueryKey(organizationId),
    queryFn: () => api.agentProfile(organizationId),
  });
}

/** Every engine some paired runner says it can start, in alphabetical order. */
export function offeredEngines(runners: readonly Runner[]): readonly string[] {
  return [...new Set(runners.flatMap((runner) => runner.engines))].toSorted();
}

/** Whether the role's work would wait: none of its engines is on any paired runner. */
export function isRoleWaiting(engines: readonly string[], runners: readonly Runner[]): boolean {
  const offered = offeredEngines(runners);
  return !engines.some((engine) => offered.includes(engine));
}

/** Engines as a person types them, the preferred first. */
export function engineListText(engines: readonly string[]): string {
  return engines.join(', ');
}

// The server's rules for a role's engines, repeated so most typing mistakes show before sending.
const engineName = /^[a-z][a-z0-9-]{0,31}$/;
const maxEnginesPerRole = 8;

/** The engines a person typed, or what is wrong with them. */
export function parseEngineList(
  text: string,
):
  | { readonly ok: true; readonly engines: readonly string[] }
  | { readonly ok: false; readonly message: string } {
  const engines = text
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  if (engines.length === 0) {
    return { ok: false, message: 'Name at least one engine, such as sim.' };
  }
  if (engines.length > maxEnginesPerRole) {
    return { ok: false, message: `Name at most ${String(maxEnginesPerRole)} engines.` };
  }
  const invalid = engines.find((name) => !engineName.test(name));
  if (invalid !== undefined) {
    return {
      ok: false,
      message: `“${invalid}” is not an engine’s name: use lowercase letters, digits and hyphens, starting with a letter.`,
    };
  }
  if (new Set(engines).size !== engines.length) {
    return { ok: false, message: 'Name each engine once.' };
  }
  return { ok: true, engines };
}

/** What to say about a refused edit. */
export function refusalOfProfileEdit(refusal: Refusal): string {
  switch (refusal.code ?? '') {
    case 'AgentProfileChanged':
      return 'Someone else changed the engines meanwhile. The fields now show what they saved; make your change again.';
    case 'AdminRequired':
      return 'Only an admin can change the engines.';
    default:
      return 'The engines couldn’t be saved. Check them and try again.';
  }
}

export function typedEngines(profile: AgentProfile): Readonly<Record<AgentRole, string>> {
  return {
    planner: engineListText(profile.planner),
    builder: engineListText(profile.builder),
    qa: engineListText(profile.qa),
  };
}
