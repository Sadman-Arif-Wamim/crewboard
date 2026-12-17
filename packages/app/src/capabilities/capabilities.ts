import {
  agentTools,
  capabilityFor,
  checkStageJobWrite,
  type CapabilityLifetimeMs,
  type RunCapability,
} from '@crewboard/domain';
import {
  ok,
  type CancellationSignal,
  type Clock,
  type OrgId,
  type Result,
} from '@crewboard/kernel';
import type { StageJobReader } from '../stage-jobs/ports.ts';
import type { FencedWrite, FencedWriteFailure } from '../stage-jobs/stage-jobs.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { CapabilityTokens, InvalidCapability } from './ports.ts';

export interface CapabilityDeps {
  readonly clock: Clock;
  readonly reader: StageJobReader;
  readonly tokens: CapabilityTokens;
  readonly tracer: Tracer;
}

/** A run's capability as its runner receives it. The token is a secret. */
export interface MintedCapability {
  readonly token: string;
  readonly expiresAtEpochMs: number;
}

/**
 * Mints the capability token of the run whose lease the runner holds, checked like a fenced write
 * on the job as it is now. Nothing is written: the token exists only in the answer, and asking
 * again mints another for the same lease.
 */
export function mintRunCapability(
  deps: CapabilityDeps & { readonly lifetimeMs: CapabilityLifetimeMs },
  input: FencedWrite & { readonly orgId: OrgId },
  signal: CancellationSignal,
): Promise<Result<MintedCapability, FencedWriteFailure>> {
  return inUseCaseSpan(deps.tracer, 'mintRunCapability', async () => {
    const job = await deps.reader.findJob(input.orgId, input.jobId, signal);
    const leased = checkStageJobWrite(job, deps.clock, input.claim);
    if (!leased.ok) {
      return leased;
    }
    const capability = capabilityFor(leased.value, deps.clock, {
      tools: agentTools,
      lifetimeMs: deps.lifetimeMs,
    });
    return ok({
      token: await deps.tokens.sign(capability),
      expiresAtEpochMs: capability.expiresAtEpochMs,
    });
  });
}

/**
 * Whose agent presents `token`: the run's capability, if the server signed it. It may have expired
 * or be stale, so it allows nothing until the policy has decided a call.
 */
export function authenticateAgent(
  deps: { readonly tokens: CapabilityTokens; readonly tracer: Tracer },
  token: string,
): Promise<Result<RunCapability, InvalidCapability>> {
  return inUseCaseSpan(deps.tracer, 'authenticateAgent', () => deps.tokens.verify(token));
}
