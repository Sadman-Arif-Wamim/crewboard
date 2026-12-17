import {
  agentTools,
  capabilityFor,
  checkStageJobWrite,
  decideToolCall,
  type CapabilityLifetimeMs,
  type LeasedStageJob,
  type RunCapability,
  type ToolCall,
  type ToolCallRefusal,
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

/** A tool call the policy allowed: whose it is, and the leased job it acts for. */
export interface AuthorizedToolCall {
  readonly capability: RunCapability;
  readonly job: LeasedStageJob;
}

/**
 * Authorizes one tool call of an agent: verifies its token, then asks the policy, against the
 * job's lease as it is now. A tool that writes asks the policy again on the job it has locked.
 */
export function authorizeToolCall(
  deps: CapabilityDeps,
  input: ToolCall & { readonly token: string },
  signal: CancellationSignal,
): Promise<Result<AuthorizedToolCall, InvalidCapability | ToolCallRefusal>> {
  return inUseCaseSpan(deps.tracer, 'authorizeToolCall', async () => {
    const capability = await deps.tokens.verify(input.token);
    if (!capability.ok) {
      return capability;
    }
    const { orgId, jobId } = capability.value;
    const job = await deps.reader.findJob(orgId, jobId, signal);
    const decided = decideToolCall(capability.value, input, job, deps.clock);
    return decided.ok ? ok({ capability: capability.value, job: decided.value }) : decided;
  });
}
