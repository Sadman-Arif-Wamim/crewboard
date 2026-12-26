import {
  RunnerId,
  err,
  ok,
  type IdGenerator,
  type OrgId,
  type Random,
  type Result,
  type UserId,
} from '@crewboard/kernel';
import type { EngineName } from '../engine/engine.ts';
import { randomBytes } from '../identity/random-bytes.ts';
import type { RunnerNotFound, RunnerUnauthenticated } from './errors.ts';
import type { ClaimedPairing, RunnerName } from './pairing.ts';

/** A runner not seen for this long is shown as offline. */
export const runnerOfflineAfterMs = 2 * 60_000;

/** When a runner was last seen is recorded at most this often. */
export const runnerActivityIntervalMs = 30_000;

/** Bytes of randomness in a runner's credential. */
export const runnerCredentialLength = 32;

/** What keeps a runner from working, as it says itself. Stable codes: the Agents page explains them. */
export const runnerProblems = [
  /** Its sandbox's image is older than the runner, so it must be rebuilt (ADR 0054). */
  'sandbox_outdated',
] as const;
export type RunnerProblem = (typeof runnerProblems)[number];

/** What a runner says of itself each time it asks for a job. */
export interface RunnerReport {
  /** The engines it can start now, by name (ADR 0043). */
  readonly engines: readonly EngineName[];
  /** Whether a project's setup can download dependencies there; null if it did not say. */
  readonly downloadsDependencies: boolean | null;
  /** Null while it can work. */
  readonly problem: RunnerProblem | null;
}

/** A paired runner of an organization, with what it last reported. Revoked runners are never loaded. */
export interface Runner extends RunnerReport {
  readonly id: RunnerId;
  readonly orgId: OrgId;
  readonly name: RunnerName;
  readonly approvedBy: UserId;
  readonly pairedAtEpochMs: number;
  readonly lastSeenAtEpochMs: number;
}

/**
 * What the Agents page shows for a runner. A runner that holds a stage's lease will be working;
 * leases are not stored yet, so a runner is idle while it keeps in touch.
 */
export type RunnerStatus = 'idle' | 'offline';

/** A runner's status at `nowEpochMs`, from when it was last seen. */
export function runnerStatus(runner: Runner, nowEpochMs: number): RunnerStatus {
  return nowEpochMs - runner.lastSeenAtEpochMs >= runnerOfflineAfterMs ? 'offline' : 'idle';
}

/** Recorded when a runner claims the credential a person approved. IDs only (ADR 0009). */
export interface RunnerPaired {
  readonly type: 'RunnerPaired';
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  readonly payload: {
    readonly orgId: OrgId;
    readonly runnerId: RunnerId;
    readonly approvedBy: UserId;
  };
}

/** Recorded when a person revokes a runner. */
export interface RunnerRevoked {
  readonly type: 'RunnerRevoked';
  readonly version: 1;
  readonly occurredAtEpochMs: number;
  readonly payload: {
    readonly orgId: OrgId;
    readonly runnerId: RunnerId;
    readonly revokedBy: UserId;
  };
}

/**
 * A new runner's ID and credential, made when it claims them. Only a hash of the credential is
 * stored, so it is never shown twice.
 */
export interface RunnerCredential {
  readonly runnerId: RunnerId;
  readonly credential: Uint8Array;
}

export function newRunnerCredential(deps: {
  readonly ids: IdGenerator;
  readonly random: Random;
}): RunnerCredential {
  return {
    runnerId: RunnerId.generate(deps.ids),
    credential: randomBytes(deps.random, runnerCredentialLength),
  };
}

/** The runner a claimed pairing creates, and its event. */
export interface RunnerPairedDecision {
  readonly runner: Runner;
  readonly event: RunnerPaired;
}

/** Decides the runner that a claimed request creates; it counts as seen when it claims. */
export function decideRunnerPaired(pairing: ClaimedPairing): RunnerPairedDecision {
  return {
    runner: {
      id: pairing.runnerId,
      orgId: pairing.orgId,
      name: pairing.name,
      approvedBy: pairing.approvedBy,
      pairedAtEpochMs: pairing.claimedAtEpochMs,
      lastSeenAtEpochMs: pairing.claimedAtEpochMs,
      engines: pairing.engines,
      downloadsDependencies: null,
      problem: null,
    },
    event: {
      type: 'RunnerPaired',
      version: 1,
      occurredAtEpochMs: pairing.claimedAtEpochMs,
      payload: {
        orgId: pairing.orgId,
        runnerId: pairing.runnerId,
        approvedBy: pairing.approvedBy,
      },
    },
  };
}

/** A runner that authenticated, and whether to record that it was seen now. */
export interface AuthenticatedRunner {
  readonly runner: Runner;
  readonly recordActivity: boolean;
}

/**
 * Accepts the runner a credential belongs to. `runner` is undefined when the credential is
 * unknown, revoked or of another organization, which get the same answer.
 */
export function authenticateRunner(
  runner: Runner | undefined,
  nowEpochMs: number,
): Result<AuthenticatedRunner, RunnerUnauthenticated> {
  if (runner === undefined) {
    return err({
      code: 'RunnerUnauthenticated',
      message: 'The request carries no valid runner credential for this organization.',
    });
  }
  return ok({
    runner,
    recordActivity: nowEpochMs - runner.lastSeenAtEpochMs >= runnerActivityIntervalMs,
  });
}

/** Decides revoking a runner; its credential stops working at once. */
export function decideRevokeRunner(
  runner: Runner | undefined,
  input: { readonly revokedBy: UserId; readonly nowEpochMs: number },
): Result<RunnerRevoked, RunnerNotFound> {
  if (runner === undefined) {
    return err({
      code: 'RunnerNotFound',
      message: 'The organization has no such runner, or it was revoked already.',
    });
  }
  return ok({
    type: 'RunnerRevoked',
    version: 1,
    occurredAtEpochMs: input.nowEpochMs,
    payload: { orgId: runner.orgId, runnerId: runner.id, revokedBy: input.revokedBy },
  });
}
