import {
  authenticateRunner,
  decideRevokeRunner,
  isAwaitingApproval,
  runnerWorkStatus,
  type PendingPairing,
  type Runner,
  type RunnerCurrentJob,
  type RunnerNotFound,
  type RunnerUnauthenticated,
  type RunnerWorkStatus,
} from '@crewboard/domain';
import {
  ok,
  type CancellationSignal,
  type Clock,
  type OrgId,
  type Result,
  type RunnerId,
  type UserId,
} from '@crewboard/kernel';
import { checkPageSize, pageOf } from '../paging.ts';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { RunnerRegistry, RunnerStore } from './ports.ts';

export interface RunnerReadDeps {
  readonly clock: Clock;
  readonly registry: RunnerRegistry;
  readonly tracer: Tracer;
}

/** A runner as the Agents page shows it. */
export interface ListedRunner {
  readonly runner: Runner;
  readonly status: RunnerWorkStatus;
  /** The job it holds an unexpired lease on; undefined unless it is working. */
  readonly currentJob: RunnerCurrentJob | undefined;
}

export interface RunnerPage {
  readonly runners: readonly ListedRunner[];
  /** Where the next page starts; absent on the last page. */
  readonly nextAfterId?: RunnerId;
}

/** One page of the organization's runners, with each one's status and current job now. */
export function listRunners(
  deps: RunnerReadDeps,
  input: { readonly orgId: OrgId; readonly afterId: RunnerId | undefined; readonly limit: number },
  signal: CancellationSignal,
): Promise<RunnerPage> {
  return inUseCaseSpan(deps.tracer, 'listRunners', async () => {
    checkPageSize(input.limit);
    const now = deps.clock.nowEpochMs();
    const rows = await deps.registry.listRunners(
      input.orgId,
      now,
      { afterId: input.afterId, limit: input.limit + 1 },
      signal,
    );
    const { items, ...next } = pageOf(
      rows.map((row) => ({ ...row, id: row.runner.id })),
      input.limit,
    );
    return {
      runners: items.map(({ runner, currentJob }) => ({
        runner,
        status: runnerWorkStatus(runner, now, currentJob),
        currentJob,
      })),
      ...next,
    };
  });
}

/**
 * The requests a person may approve now. At most 20 wait at once, so they come in one list.
 * Their codes are never part of it: only the runner's log shows a code (ADR 0026).
 */
export function listPendingPairings(
  deps: RunnerReadDeps,
  orgId: OrgId,
  signal: CancellationSignal,
): Promise<readonly PendingPairing[]> {
  return inUseCaseSpan(deps.tracer, 'listPendingPairings', async () => {
    const now = deps.clock.nowEpochMs();
    const pairings = await deps.registry.listPendingPairings(orgId, now, signal);
    return pairings.filter((pairing): pairing is PendingPairing =>
      isAwaitingApproval(pairing, now),
    );
  });
}

/** A signed-in person revokes a runner; its credential stops working on its next request. */
export function revokeRunner(
  deps: { readonly clock: Clock; readonly store: RunnerStore; readonly tracer: Tracer },
  input: { readonly runnerId: RunnerId; readonly revokedBy: UserId; readonly traceId: string },
): Promise<Result<{ readonly eventSeq: number }, RunnerNotFound>> {
  return inUseCaseSpan(deps.tracer, 'revokeRunner', async () => {
    const runner = await deps.store.lockRunner(input.runnerId);
    const decision = decideRevokeRunner(runner, {
      revokedBy: input.revokedBy,
      nowEpochMs: deps.clock.nowEpochMs(),
    });
    if (!decision.ok) {
      return decision;
    }
    return ok(await deps.store.revoke(decision.value, input.traceId));
  });
}

/**
 * Finds the runner a request's credential belongs to, in the organization of its path, and
 * records that it was seen, at most every 30 seconds.
 */
export function authenticateRunnerRequest(
  deps: RunnerReadDeps,
  input: { readonly orgId: OrgId; readonly credential: Uint8Array },
  signal: CancellationSignal,
): Promise<Result<Runner, RunnerUnauthenticated>> {
  return inUseCaseSpan(deps.tracer, 'authenticateRunner', async () => {
    const runner = await deps.registry.findByCredential(input.orgId, input.credential, signal);
    const now = deps.clock.nowEpochMs();
    const authenticated = authenticateRunner(runner, now);
    if (!authenticated.ok) {
      return authenticated;
    }
    if (authenticated.value.recordActivity) {
      await deps.registry.recordSeen(input.orgId, authenticated.value.runner.id, now, signal);
      return ok({ ...authenticated.value.runner, lastSeenAtEpochMs: now });
    }
    return ok(authenticated.value.runner);
  });
}
