import {
  approvePairing,
  decideRunnerPaired,
  explainUnclaimed,
  newRunnerCredential,
  parseRunnerName,
  requestPairing,
  type ApprovedPairing,
  type EngineName,
  type InvalidRunnerName,
  type OrganizationNotFound,
  type PairingAlreadyApproved,
  type PairingAlreadyClaimed,
  type PairingCodeMismatch,
  type PairingExpired,
  type PairingLocked,
  type PairingNotFound,
  type RequestedPairing,
  type Runner,
  type TooManyPairingRequests,
} from '@crewboard/domain';
import {
  ok,
  type CancellationSignal,
  type Clock,
  type IdGenerator,
  type OrgId,
  type Random,
  type Result,
  type RunnerPairingId,
  type UserId,
} from '@crewboard/kernel';
import { inUseCaseSpan, type Tracer } from '../tracing.ts';
import type { PairingCodes, RunnerRegistry, RunnerStore } from './ports.ts';

export interface PairingRequestDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly random: Random;
  readonly registry: RunnerRegistry;
  readonly tracer: Tracer;
}

/** A runner asks to pair with the organization. Nobody is signed in; anyone may ask. */
export function requestRunnerPairing(
  deps: PairingRequestDeps,
  input: {
    readonly orgId: OrgId;
    readonly name: string;
    /** The engines it says it can start. */
    readonly engines: readonly EngineName[];
  },
  signal: CancellationSignal,
): Promise<
  Result<RequestedPairing, InvalidRunnerName | OrganizationNotFound | TooManyPairingRequests>
> {
  return inUseCaseSpan(deps.tracer, 'requestRunnerPairing', async () => {
    const name = parseRunnerName(input.name);
    if (!name.ok) {
      return name;
    }
    return deps.registry.requestPairing(
      input.orgId,
      deps.clock.nowEpochMs(),
      (organization) =>
        requestPairing(deps, {
          orgId: input.orgId,
          name: name.value,
          engines: input.engines,
          organization,
        }),
      signal,
    );
  });
}

export type ApprovePairingFailure =
  | PairingNotFound
  | PairingExpired
  | PairingAlreadyApproved
  | PairingAlreadyClaimed
  | PairingLocked
  | PairingCodeMismatch;

/**
 * A signed-in person approves a request by typing the code from the runner's log (ADR 0026).
 * A wrong code is counted, in the same transaction as the refusal it answers.
 */
export function approveRunnerPairing(
  deps: {
    readonly clock: Clock;
    readonly store: RunnerStore;
    readonly codes: PairingCodes;
    readonly tracer: Tracer;
  },
  input: {
    readonly pairingId: RunnerPairingId;
    readonly approvedBy: UserId;
    readonly code: string;
  },
): Promise<Result<ApprovedPairing, ApprovePairingFailure>> {
  return inUseCaseSpan(deps.tracer, 'approveRunnerPairing', async () => {
    const stored = await deps.store.lockPairing(input.pairingId);
    const codeMatches = stored !== undefined && deps.codes.matches(input.code, stored.codeHash);
    const approval = approvePairing(stored?.pairing, deps.clock.nowEpochMs(), {
      approvedBy: input.approvedBy,
      codeMatches,
    });
    if (approval.ok) {
      await deps.store.saveApproval(approval.value);
    } else if (approval.error.code === 'PairingCodeMismatch') {
      await deps.store.recordWrongCode(input.pairingId);
    }
    return approval;
  });
}

/** What a runner's poll got: its credential, once, or word to keep waiting. */
export type ClaimAnswer =
  | {
      readonly kind: 'claimed';
      readonly runner: Runner;
      /** In plain text here only; storage holds its hash. */
      readonly credential: Uint8Array;
      /** The seq of its `runner.paired` event. */
      readonly eventSeq: number;
    }
  | { readonly kind: 'waiting' };

/**
 * A runner polls for its credential with the poll secret it was given. Once its request is
 * approved, the first poll gets the credential, made there and then; no later one does.
 */
export function claimRunnerPairing(
  deps: PairingRequestDeps,
  input: {
    readonly orgId: OrgId;
    readonly pairingId: RunnerPairingId;
    readonly pollSecret: Uint8Array;
    readonly traceId: string;
  },
  signal: CancellationSignal,
): Promise<Result<ClaimAnswer, PairingNotFound | PairingExpired | PairingAlreadyClaimed>> {
  return inUseCaseSpan(deps.tracer, 'claimRunnerPairing', async () => {
    const now = deps.clock.nowEpochMs();
    const { runnerId, credential } = newRunnerCredential(deps);
    const outcome = await deps.registry.claimPairing(
      { ...input, runnerId, credential, nowEpochMs: now },
      decideRunnerPaired,
      signal,
    );
    if (outcome.kind === 'claimed') {
      return ok({
        kind: 'claimed' as const,
        runner: outcome.runner,
        credential,
        eventSeq: outcome.eventSeq,
      });
    }
    const unclaimed = explainUnclaimed(outcome.pairing, now);
    return unclaimed.ok ? ok({ kind: 'waiting' as const }) : unclaimed;
  });
}
