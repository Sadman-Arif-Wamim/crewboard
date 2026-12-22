// Whether an agent's request for permission is allowed (ADR 0044): by its role's contract, then by
// the paths it names. The agent only asks for what it chooses to ask for; see workspace-files.ts.
import type { PermissionRefusalReason, ProgressEntry } from '@crewboard/domain';
import { assertNever } from '@crewboard/kernel';
import type { RolePermissions } from '@crewboard/role-contracts';

/** Which paths the agent may use. */
export interface PathRules {
  /** Why the agent may not use `path`; null when it may. */
  refusalOf(path: string): Promise<PermissionRefusalReason | null>;
}

/** A permission option an agent offers, as ACP describes it. */
export interface PermissionOption {
  readonly optionId: string;
  readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
}

/** The kinds of tool call ACP knows; an agent may leave its call's out. */
export type ToolCallKind = Extract<ProgressEntry, { kind: 'permission' }>['tool'];

/** What a permission request asks about: everything the agent has said of the tool call. */
export interface PermissionRequest {
  readonly kinds: readonly ToolCallKind[];
  readonly paths: readonly string[];
  readonly options: readonly PermissionOption[];
}

export type PermissionOutcome =
  { readonly outcome: 'selected'; readonly optionId: string } | { readonly outcome: 'cancelled' };

/** What was decided about a permission request, and the answer that says so. */
export interface PermissionDecision {
  /** Why it was refused; null when it was allowed. */
  readonly refusal: PermissionRefusalReason | null;
  readonly outcome: PermissionOutcome;
}

async function pathsRefusal(
  rules: PathRules,
  paths: readonly string[],
): Promise<PermissionRefusalReason | null> {
  for (const path of paths) {
    const refusal = await rules.refusalOf(path);
    if (refusal !== null) {
      return refusal;
    }
  }
  return null;
}

/** Why the contract refuses one kind of tool call, whatever its paths; null when it does not. */
function kindRefusal(
  kind: ToolCallKind,
  permissions: RolePermissions,
): PermissionRefusalReason | null {
  switch (kind) {
    case 'read':
    case 'search':
      return null;
    case 'edit':
    case 'delete':
    case 'move':
      return permissions.changeFiles ? null : 'file_changes_not_allowed';
    case 'execute':
      return permissions.runCommands ? null : 'commands_not_allowed';
    case 'fetch':
      return permissions.useNetwork ? null : 'network_not_allowed';
    case 'think':
    case 'switch_mode':
    case 'other':
      return 'unknown_kind';
    default:
      return assertNever(kind);
  }
}

/** These say nothing of what the call will do, so they neither allow it nor count against it. */
const vagueKinds: ReadonlySet<ToolCallKind> = new Set(['think', 'switch_mode', 'other']);
/** Kinds that need no path. A command that the contract allows runs in the workspace. */
const pathlessKinds: ReadonlySet<ToolCallKind> = new Set(['execute', 'fetch']);

async function refusalFor(
  rules: PathRules,
  { kinds, paths }: PermissionRequest,
  permissions: RolePermissions,
): Promise<PermissionRefusalReason | null> {
  const telling = kinds.filter((kind) => !vagueKinds.has(kind));
  if (telling.length === 0) {
    return 'unknown_kind';
  }
  for (const kind of telling) {
    const refusal = kindRefusal(kind, permissions);
    if (refusal !== null) {
      return refusal;
    }
  }
  if (paths.length === 0 && !telling.every((kind) => pathlessKinds.has(kind))) {
    return 'outside_workspace';
  }
  return pathsRefusal(rules, paths);
}

/**
 * The strict rule (ADR 0044): a request is allowed only when the role's contract allows every kind
 * the agent has called it, and every path it names is inside the workspace. One that says no kind,
 * or names no path where its kind needs one, is refused. Answers "allow once" or "reject once",
 * never "always", so each request is decided afresh.
 */
export async function decidePermission(
  rules: PathRules,
  request: PermissionRequest,
  permissions: RolePermissions,
): Promise<PermissionDecision> {
  const refusal = await refusalFor(rules, request, permissions);
  const wanted: readonly PermissionOption['kind'][] =
    refusal === null ? ['allow_once'] : ['reject_once', 'reject_always'];
  const option = wanted
    .map((kind) => request.options.find((offered) => offered.kind === kind))
    .find((offered) => offered !== undefined);
  if (option !== undefined) {
    return { refusal, outcome: { outcome: 'selected', optionId: option.optionId } };
  }
  // Allowed but only "always" offered, or nothing to reject with: refuse by cancelling.
  return { refusal: refusal ?? 'no_allow_once', outcome: { outcome: 'cancelled' } };
}
