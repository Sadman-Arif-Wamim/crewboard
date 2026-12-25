// Which engines may fill each role in an organization (ADR 0043), and what a run may use (ADR 0049):
// members read it, admins edit it.
import {
  decideUpdateAgentProfile,
  parseRoleEngines,
  parseRoleLimits,
  type AgentProfile,
  type AgentProfileChanged,
  type AgentRole,
  type InvalidAgentProfile,
  type InvalidEngineName,
  type InvalidRunLimits,
  type RoleLimits,
} from '@crewboard/domain';
import {
  ok,
  type CancellationSignal,
  type Clock,
  type OrgId,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { AgentProfileReader, AgentProfileStore } from './ports.ts';

/** The organization's agent profile, for a member of it. */
export function readAgentProfile(
  deps: { readonly reader: AgentProfileReader; readonly tracer: Tracer },
  orgId: OrgId,
  signal: CancellationSignal,
): Promise<AgentProfile> {
  return inUseCaseSpan(deps.tracer, 'readAgentProfile', () => deps.reader.read(orgId, signal));
}

/**
 * An admin replaces each role's engines, and its limits if given, if the profile is still the
 * revision they read. Jobs already waiting follow the new profile, since a claim reads it (ADR 0043).
 */
export function updateAgentProfile(
  deps: { readonly clock: Clock; readonly store: AgentProfileStore; readonly tracer: Tracer },
  input: {
    readonly orgId: OrgId;
    readonly expectedRevision: number;
    readonly engines: Readonly<Record<AgentRole, readonly string[]>>;
    /** Kept as they are without it, as when a client from before limits edits the engines. */
    readonly limits?: RoleLimits;
    readonly updatedBy: UserId;
    readonly traceId: string;
  },
): Promise<
  Result<
    { readonly profile: AgentProfile; readonly eventSeq: number },
    InvalidAgentProfile | InvalidEngineName | InvalidRunLimits | AgentProfileChanged
  >
> {
  return inUseCaseSpan(deps.tracer, 'updateAgentProfile', async () => {
    const engines = parseRoleEngines(input.engines);
    if (!engines.ok) {
      return engines;
    }
    const limits = input.limits === undefined ? undefined : parseRoleLimits(input.limits);
    if (limits?.ok === false) {
      return limits;
    }
    const updated = decideUpdateAgentProfile(await deps.store.lock(), {
      orgId: input.orgId,
      expectedRevision: input.expectedRevision,
      engines: engines.value,
      ...(limits === undefined ? {} : { limits: limits.value }),
      updatedBy: input.updatedBy,
      nowEpochMs: deps.clock.nowEpochMs(),
    });
    if (!updated.ok) {
      return updated;
    }
    const { eventSeq } = await deps.store.save(updated.value, input.traceId);
    return ok({ profile: updated.value.payload.profile, eventSeq });
  });
}
