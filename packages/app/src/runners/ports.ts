import type {
  ApprovedPairing,
  ClaimedPairing,
  PairingOrganization,
  RequestedPairing,
  Runner,
  RunnerCurrentJob,
  RunnerPairedDecision,
  RunnerPairing,
  RunnerRevoked,
} from '@crewboard/domain';
import type {
  CancellationSignal,
  OrgId,
  Result,
  RunnerId,
  RunnerPairingId,
} from '@crewboard/kernel';

/** Checks a typed pairing code against the stored hash of the real one, in constant time. */
export interface PairingCodes {
  matches(typedCode: string, codeHash: Uint8Array): boolean;
}

/** A pairing request, with the hash of its code, as storage holds it. */
export interface StoredPairing {
  readonly pairing: RunnerPairing;
  readonly codeHash: Uint8Array;
}

/** What a runner's claim did: took its credential, or found the request not ready to give one. */
export type ClaimOutcome =
  | { readonly kind: 'claimed'; readonly runner: Runner; readonly eventSeq: number }
  /** `pairing` is undefined when the ID is unknown or the poll secret does not match. */
  | { readonly kind: 'unclaimed'; readonly pairing: RunnerPairing | undefined };

/** A runner with the stage job it holds an unexpired lease on, if any. */
export interface RunnerRow {
  readonly runner: Runner;
  readonly currentJob: RunnerCurrentJob | undefined;
}

/** Where a page of runners starts, and how long it is. */
export interface RunnerPageRequest {
  /** The page starts after this runner; without it, at the organization's first. */
  readonly afterId: RunnerId | undefined;
  readonly limit: number;
}

/**
 * Pairing requests and runners, for the calls a runner makes before or without a session, and
 * for reads. Each call is one transaction of the organization, under its row-level security.
 * Secrets arrive in plain text and are stored and looked up only as hashes.
 */
export interface RunnerRegistry {
  /**
   * Locks the organization, clears up to 100 of its requests that expired unclaimed by
   * `nowEpochMs`, counts the unclaimed ones that have not, and stores the request `decide` makes
   * from that, with the hashes of its code and poll secret. Stores nothing when `decide` refuses.
   */
  requestPairing<Failure>(
    orgId: OrgId,
    nowEpochMs: number,
    decide: (organization: PairingOrganization) => Result<RequestedPairing, Failure>,
    signal: CancellationSignal,
  ): Promise<Result<RequestedPairing, Failure>>;
  /**
   * Marks the request claimed in one conditional update, which succeeds only for an approved,
   * unexpired, unclaimed request whose poll secret matches, so two claims never both succeed.
   * Then stores the runner `decide` makes, with the hash of its credential, and its event.
   */
  claimPairing(
    input: {
      readonly orgId: OrgId;
      readonly pairingId: RunnerPairingId;
      readonly pollSecret: Uint8Array;
      readonly runnerId: RunnerId;
      readonly credential: Uint8Array;
      readonly nowEpochMs: number;
      readonly traceId: string;
    },
    decide: (claimed: ClaimedPairing) => RunnerPairedDecision,
    signal: CancellationSignal,
  ): Promise<ClaimOutcome>;
  /** The organization's pending requests that have not expired, oldest first. */
  listPendingPairings(
    orgId: OrgId,
    nowEpochMs: number,
    signal: CancellationSignal,
  ): Promise<readonly RunnerPairing[]>;
  /**
   * Runners that were not revoked, in id order, each with the job whose lease it holds at
   * `nowEpochMs`, the app's clock: the one expiring last, should it hold more than one.
   */
  listRunners(
    orgId: OrgId,
    nowEpochMs: number,
    page: RunnerPageRequest,
    signal: CancellationSignal,
  ): Promise<readonly RunnerRow[]>;
  /** The organization's runner the credential belongs to, unless it was revoked. */
  findByCredential(
    orgId: OrgId,
    credential: Uint8Array,
    signal: CancellationSignal,
  ): Promise<Runner | undefined>;
  recordSeen(
    orgId: OrgId,
    runnerId: RunnerId,
    atEpochMs: number,
    signal: CancellationSignal,
  ): Promise<void>;
}

/**
 * Pairing requests and runners inside the transaction of a person's write, which also stores its
 * idempotency record, so the change and the stored response commit together.
 */
export interface RunnerStore {
  /** The request, locked until the transaction ends; undefined if the organization has none. */
  lockPairing(id: RunnerPairingId): Promise<StoredPairing | undefined>;
  /** Counts one more wrong code typed for the request. */
  recordWrongCode(id: RunnerPairingId): Promise<void>;
  saveApproval(pairing: ApprovedPairing): Promise<void>;
  /** The runner, locked until the transaction ends; undefined if unknown or revoked. */
  lockRunner(id: RunnerId): Promise<Runner | undefined>;
  /** Revokes the runner and appends its event; answers the event's seq. */
  revoke(event: RunnerRevoked, traceId: string): Promise<{ readonly eventSeq: number }>;
}
