import {
  RunnerPairingId,
  err,
  ok,
  type Brand,
  type Clock,
  type IdGenerator,
  type OrgId,
  type Random,
  type Result,
  type RunnerId,
  type UserId,
} from '@crewboard/kernel';
import type { EngineName } from '../engine/engine.ts';
import { randomBytes } from '../identity/random-bytes.ts';
import type {
  InvalidRunnerName,
  OrganizationNotFound,
  PairingAlreadyApproved,
  PairingAlreadyClaimed,
  PairingCodeMismatch,
  PairingExpired,
  PairingLocked,
  PairingNotFound,
  TooManyPairingRequests,
} from './errors.ts';

/** A pairing request expires this long after it was made, approved or not (ADR 0026). */
export const pairingLifetimeMs = 10 * 60_000;

/** At most this many unexpired requests wait in an organization at once. */
export const maxPendingPairings = 20;

/** After this many wrong codes, a request can no longer be approved. */
export const maxPairingCodeAttempts = 5;

/** How often a runner asks whether its request was approved. */
export const pairingPollIntervalSeconds = 5;

/** No 0, O, 1, I, L or U, which are read for one another. */
export const pairingCodeAlphabet = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
export const pairingCodeLength = 8;

/** Bytes of randomness in the secret a runner polls with. */
export const pollSecretLength = 32;

export const maxRunnerNameLength = 64;

/** What a runner calls itself, shown to the people who approve it. Untrusted. */
export type RunnerName = Brand<string, 'RunnerName'>;

const controlCharacter = /\p{Cc}/u;
/** Marks and overrides that change the order text is shown in, which can disguise a name. */
const reorderingCharacter = /[؜‎‏‪-‮⁦-⁩]/u;

/** Parses a runner's name: trimmed, 1 to 64 characters, nothing that hides what it says. */
export function parseRunnerName(input: string): Result<RunnerName, InvalidRunnerName> {
  const name = input.normalize('NFC').trim();
  const length = Array.from(name).length;
  if (
    length === 0 ||
    length > maxRunnerNameLength ||
    controlCharacter.test(name) ||
    reorderingCharacter.test(name)
  ) {
    return err({
      code: 'InvalidRunnerName',
      message: `A runner's name must be 1 to ${String(maxRunnerNameLength)} characters, without control characters or ones that reorder text.`,
    });
  }
  // Safe: checked just above.
  return ok(name as RunnerName);
}

interface PairingBase {
  readonly id: RunnerPairingId;
  readonly orgId: OrgId;
  readonly name: RunnerName;
  readonly requestedAtEpochMs: number;
  readonly expiresAtEpochMs: number;
  /** The engines the runner said it can start when it asked. */
  readonly engines: readonly EngineName[];
}

/** Waiting for a person to type its code. */
export interface PendingPairing extends PairingBase {
  readonly status: 'pending';
  readonly failedCodeAttempts: number;
}

/** Approved; waiting for the runner to claim its credential. */
export interface ApprovedPairing extends PairingBase {
  readonly status: 'approved';
  readonly approvedBy: UserId;
  readonly approvedAtEpochMs: number;
}

/** The runner has its credential. */
export interface ClaimedPairing extends PairingBase {
  readonly status: 'claimed';
  readonly approvedBy: UserId;
  readonly approvedAtEpochMs: number;
  readonly claimedAtEpochMs: number;
  readonly runnerId: RunnerId;
}

export type RunnerPairing = PendingPairing | ApprovedPairing | ClaimedPairing;

export interface PairingDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly random: Random;
}

/**
 * A new request and its two secrets, which only the runner ever sees in plain text: storage
 * keeps their hashes.
 */
export interface RequestedPairing {
  readonly pairing: PendingPairing;
  /** Shown in the runner's log as `KDPW-7QXM`, and typed by the person who approves it. */
  readonly code: string;
  readonly pollSecret: Uint8Array;
}

/** A character of the code, drawn without bias: draws past the last whole alphabet are redrawn. */
function codeCharacter(random: Random): string {
  const size = pairingCodeAlphabet.length;
  const limit = Math.floor(2 ** 32 / size) * size;
  for (;;) {
    const draw = random.nextUint32();
    if (draw < limit) {
      return pairingCodeAlphabet.charAt(draw % size);
    }
  }
}

/** The organization a runner asked to pair with, as storage found it. */
export type PairingOrganization =
  | { readonly kind: 'missing' }
  /** `pendingCount` requests are waiting in it, unexpired. */
  | { readonly kind: 'found'; readonly pendingCount: number };

/**
 * Starts a request to pair, unless the organization does not exist or already has the most
 * requests waiting that it holds at once.
 */
export function requestPairing(
  deps: PairingDeps,
  input: {
    readonly orgId: OrgId;
    readonly name: RunnerName;
    readonly engines: readonly EngineName[];
    readonly organization: PairingOrganization;
  },
): Result<RequestedPairing, OrganizationNotFound | TooManyPairingRequests> {
  if (input.organization.kind === 'missing') {
    return err({
      code: 'OrganizationNotFound',
      message: 'There is no organization with this ID. Check the ID the runner was started with.',
    });
  }
  if (input.organization.pendingCount >= maxPendingPairings) {
    return err(tooManyPairingRequests);
  }
  const now = deps.clock.nowEpochMs();
  const characters = Array.from({ length: pairingCodeLength }, () => codeCharacter(deps.random));
  return ok({
    pairing: {
      status: 'pending',
      id: RunnerPairingId.generate(deps.ids),
      orgId: input.orgId,
      name: input.name,
      requestedAtEpochMs: now,
      expiresAtEpochMs: now + pairingLifetimeMs,
      engines: input.engines,
      failedCodeAttempts: 0,
    },
    code: `${characters.slice(0, 4).join('')}-${characters.slice(4).join('')}`,
    pollSecret: randomBytes(deps.random, pollSecretLength),
  });
}

export const tooManyPairingRequests: TooManyPairingRequests = {
  code: 'TooManyPairingRequests',
  message: 'Too many requests to pair a runner. Wait a few minutes, then try again.',
};

/**
 * A code as it is hashed, both when it is made and when a person types it: case, spaces and
 * hyphens do not matter.
 */
export function normalizePairingCode(code: string): string {
  return code.replace(/[\s-]/g, '').toUpperCase();
}

const pairingNotFound: PairingNotFound = {
  code: 'PairingNotFound',
  message: 'There is no such request to pair a runner.',
};

function isExpired(pairing: RunnerPairing, nowEpochMs: number): boolean {
  return nowEpochMs >= pairing.expiresAtEpochMs;
}

function expired(): PairingExpired {
  return {
    code: 'PairingExpired',
    message: 'The request to pair this runner has expired. Start the runner again to pair it.',
  };
}

/** Whether the request can still be approved, and how many wrong codes it still takes. */
export function attemptsLeft(pairing: PendingPairing): number {
  return Math.max(0, maxPairingCodeAttempts - pairing.failedCodeAttempts);
}

/**
 * Approves a pending request when the person typed the code from the runner's log. Whether the
 * typed code matches is decided by comparing hashes in constant time, outside the domain. A
 * wrong code is refused with how many tries are left; storage records the failed attempt.
 */
export function approvePairing(
  pairing: RunnerPairing | undefined,
  nowEpochMs: number,
  input: { readonly approvedBy: UserId; readonly codeMatches: boolean },
): Result<
  ApprovedPairing,
  | PairingNotFound
  | PairingExpired
  | PairingAlreadyApproved
  | PairingAlreadyClaimed
  | PairingLocked
  | PairingCodeMismatch
> {
  if (pairing === undefined) {
    return err(pairingNotFound);
  }
  if (pairing.status === 'claimed') {
    return err(alreadyClaimed());
  }
  if (pairing.status === 'approved') {
    return err({ code: 'PairingAlreadyApproved', message: 'This runner was approved already.' });
  }
  if (isExpired(pairing, nowEpochMs)) {
    return err(expired());
  }
  const left = attemptsLeft(pairing);
  if (left === 0) {
    return err({
      code: 'PairingLocked',
      message:
        'Too many wrong codes were typed for this runner. Start the runner again to pair it.',
    });
  }
  if (!input.codeMatches) {
    return err({
      code: 'PairingCodeMismatch',
      message: 'That is not the code in the runner’s log.',
      attemptsLeft: left - 1,
    });
  }
  return ok({
    status: 'approved',
    id: pairing.id,
    orgId: pairing.orgId,
    name: pairing.name,
    requestedAtEpochMs: pairing.requestedAtEpochMs,
    expiresAtEpochMs: pairing.expiresAtEpochMs,
    engines: pairing.engines,
    approvedBy: input.approvedBy,
    approvedAtEpochMs: nowEpochMs,
  });
}

function alreadyClaimed(): PairingAlreadyClaimed {
  return {
    code: 'PairingAlreadyClaimed',
    message: 'This runner already received its credential. Start the runner again to pair it.',
  };
}

/** What a runner's poll learns when it did not claim a credential. */
export type UnclaimedPairing = 'waiting';

/**
 * Explains a claim that did not hand out a credential, from the request as it stands: still
 * waiting for approval, or refused for good. `pairing` is undefined when the ID is unknown or
 * the poll secret does not match, which are not told apart.
 */
export function explainUnclaimed(
  pairing: RunnerPairing | undefined,
  nowEpochMs: number,
): Result<UnclaimedPairing, PairingNotFound | PairingExpired | PairingAlreadyClaimed> {
  if (pairing === undefined) {
    return err(pairingNotFound);
  }
  if (pairing.status === 'claimed') {
    return err(alreadyClaimed());
  }
  if (isExpired(pairing, nowEpochMs)) {
    return err(expired());
  }
  return ok('waiting');
}

/** Whether the request waits for a person, which is what the Agents page lists. */
export function isAwaitingApproval(pairing: RunnerPairing, nowEpochMs: number): boolean {
  return (
    pairing.status === 'pending' && !isExpired(pairing, nowEpochMs) && attemptsLeft(pairing) > 0
  );
}
