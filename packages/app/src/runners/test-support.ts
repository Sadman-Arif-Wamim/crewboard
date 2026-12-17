// In-memory runner storage, for tests of this package and of the server. It keeps what the use
// cases rely on from Postgres: each organization sees only its own requests and runners, a
// request is claimed at most once, and revoked runners are never found. Its "hashes" are the
// secrets themselves, encoded, which only a test may get away with.
import {
  normalizePairingCode,
  type ApprovedPairing,
  type Runner,
  type RunnerCurrentJob,
  type RunnerPairing,
} from '@crewboard/domain';
import type { OrgId, RunnerId, RunnerPairingId } from '@crewboard/kernel';
import type { PairingCodes, RunnerRegistry, RunnerStore, StoredPairing } from './ports.ts';

/** The code's characters as bytes; codes are ASCII. */
function codeBytes(code: string): Uint8Array {
  return Uint8Array.from(
    Array.from(normalizePairingCode(code), (character) => character.charCodeAt(0)),
  );
}

function key(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

interface StoredRequest extends StoredPairing {
  readonly pollSecret: string;
}

export interface InMemoryRunners {
  readonly registry: RunnerRegistry;
  /** The store a person's write uses, acting for `orgId`. */
  storeFor(orgId: OrgId): RunnerStore;
  readonly codes: PairingCodes;
  /** Organizations that exist; a request for any other is refused. */
  addOrganization(orgId: OrgId): void;
  pairing(id: RunnerPairingId): RunnerPairing | undefined;
  failedAttempts(id: RunnerPairingId): number;
  runner(id: RunnerId): Runner | undefined;
  /** Adds a paired runner with its credential, as if it had claimed one. */
  addRunner(runner: Runner, credential: Uint8Array): void;
  /** Gives the runner a job it holds a lease on, or takes it away. */
  setCurrentJob(id: RunnerId, job: RunnerCurrentJob | undefined): void;
  /** Types of the events appended, in order. */
  readonly events: readonly string[];
}

export function createInMemoryRunners(): InMemoryRunners {
  const organizations = new Set<OrgId>();
  const requests = new Map<RunnerPairingId, StoredRequest>();
  const runners = new Map<RunnerId, { readonly runner: Runner; readonly credential: string }>();
  const revoked = new Set<RunnerId>();
  const currentJobs = new Map<RunnerId, RunnerCurrentJob>();
  const events: string[] = [];

  const ofOrg = (orgId: OrgId, id: RunnerPairingId) => {
    const stored = requests.get(id);
    return stored?.pairing.orgId === orgId ? stored : undefined;
  };
  const activeRunner = (orgId: OrgId, id: RunnerId) => {
    const found = runners.get(id);
    return found?.runner.orgId === orgId && !revoked.has(id) ? found.runner : undefined;
  };
  const update = (id: RunnerPairingId, pairing: RunnerPairing) => {
    const stored = requests.get(id);
    if (stored !== undefined) {
      requests.set(id, { ...stored, pairing });
    }
  };

  const registry: RunnerRegistry = {
    requestPairing: (orgId, nowEpochMs, decide) => {
      const pendingCount = [...requests.values()].filter(
        ({ pairing }) =>
          pairing.orgId === orgId &&
          pairing.status !== 'claimed' &&
          nowEpochMs < pairing.expiresAtEpochMs,
      ).length;
      const decided = decide(
        organizations.has(orgId) ? { kind: 'found', pendingCount } : { kind: 'missing' },
      );
      if (decided.ok) {
        const { pairing, code, pollSecret } = decided.value;
        requests.set(pairing.id, {
          pairing,
          codeHash: codeBytes(code),
          pollSecret: key(pollSecret),
        });
      }
      return Promise.resolve(decided);
    },
    claimPairing: (input, decide) => {
      const stored = ofOrg(input.orgId, input.pairingId);
      const matches = stored?.pollSecret === key(input.pollSecret);
      const pairing = matches ? stored.pairing : undefined;
      if (pairing?.status !== 'approved' || input.nowEpochMs >= pairing.expiresAtEpochMs) {
        return Promise.resolve({ kind: 'unclaimed', pairing });
      }
      const claimed = {
        ...pairing,
        status: 'claimed' as const,
        claimedAtEpochMs: input.nowEpochMs,
        runnerId: input.runnerId,
      };
      update(pairing.id, claimed);
      const { runner } = decide(claimed);
      runners.set(runner.id, { runner, credential: key(input.credential) });
      events.push('runner.paired');
      return Promise.resolve({ kind: 'claimed', runner, eventSeq: events.length });
    },
    listPendingPairings: (orgId, nowEpochMs) =>
      Promise.resolve(
        [...requests.values()]
          .map(({ pairing }) => pairing)
          .filter(
            (pairing) =>
              pairing.orgId === orgId &&
              pairing.status === 'pending' &&
              nowEpochMs < pairing.expiresAtEpochMs,
          ),
      ),
    listRunners: (orgId, nowEpochMs, { afterId, limit }) =>
      Promise.resolve(
        [...runners.values()]
          .map(({ runner }) => runner)
          .filter((runner) => activeRunner(orgId, runner.id) !== undefined)
          .sort((a, b) => a.id.localeCompare(b.id))
          .filter((runner) => afterId === undefined || runner.id > afterId)
          .slice(0, limit)
          .map((runner) => {
            const job = currentJobs.get(runner.id);
            return {
              runner,
              currentJob:
                job !== undefined && nowEpochMs < job.leaseExpiresAtEpochMs ? job : undefined,
            };
          }),
      ),
    findByCredential: (orgId, credential) => {
      const found = [...runners.values()].find(({ credential: held }) => held === key(credential));
      return Promise.resolve(
        found === undefined ? undefined : activeRunner(orgId, found.runner.id),
      );
    },
    recordSeen: (_orgId, runnerId, atEpochMs) => {
      const found = runners.get(runnerId);
      if (found !== undefined) {
        runners.set(runnerId, {
          ...found,
          runner: { ...found.runner, lastSeenAtEpochMs: atEpochMs },
        });
      }
      return Promise.resolve();
    },
  };

  const failed = new Map<RunnerPairingId, number>();

  return {
    registry,
    storeFor: (orgId) => ({
      lockPairing: (id) => {
        const stored = ofOrg(orgId, id);
        return Promise.resolve(
          stored === undefined ? undefined : { pairing: stored.pairing, codeHash: stored.codeHash },
        );
      },
      recordWrongCode: (id) => {
        const stored = ofOrg(orgId, id);
        if (stored?.pairing.status === 'pending') {
          update(id, {
            ...stored.pairing,
            failedCodeAttempts: stored.pairing.failedCodeAttempts + 1,
          });
          failed.set(id, (failed.get(id) ?? 0) + 1);
        }
        return Promise.resolve();
      },
      saveApproval: (pairing: ApprovedPairing) => {
        update(pairing.id, pairing);
        return Promise.resolve();
      },
      lockRunner: (id) => Promise.resolve(activeRunner(orgId, id)),
      revoke: (event) => {
        revoked.add(event.payload.runnerId);
        events.push('runner.revoked');
        return Promise.resolve({ eventSeq: events.length });
      },
    }),
    codes: {
      matches: (typedCode, codeHash) => key(codeBytes(typedCode)) === key(codeHash),
    },
    addOrganization: (orgId) => organizations.add(orgId),
    pairing: (id) => requests.get(id)?.pairing,
    failedAttempts: (id) => failed.get(id) ?? 0,
    runner: (id) => (revoked.has(id) ? undefined : runners.get(id)?.runner),
    addRunner: (runner, credential) => {
      runners.set(runner.id, { runner, credential: key(credential) });
    },
    setCurrentJob: (id, job) => {
      if (job === undefined) {
        currentJobs.delete(id);
      } else {
        currentJobs.set(id, job);
      }
    },
    events,
  };
}
