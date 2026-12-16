import { RunnerId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  checkRunnerWrite,
  expireLease,
  grantLease,
  parseFencingToken,
  parseLeaseDuration,
  releaseLease,
  renewLease,
  unleasedStage,
  type FencingToken,
  type LeaseClaim,
  type LeaseDurationMs,
  type StageLease,
} from './lease.ts';

const runnerIds = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_800_000_000_000 }),
  createSeededRandom(5),
);
const runners: readonly RunnerId[] = Array.from({ length: 3 }, () => RunnerId.generate(runnerIds));
const [firstRunner = RunnerId.generate(runnerIds)] = runners;

function parsed<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

const durations: readonly LeaseDurationMs[] = [1_000, 5_000, 30_000].map((ms) =>
  parsed(parseLeaseDuration(ms)),
);

/** Who makes a claim: a runner, with a token it was given or one it made up. */
const aClaimSource = fc.oneof(
  fc.record({ kind: fc.constant('given'), index: fc.nat() }),
  fc.record({
    kind: fc.constant('made-up'),
    runner: fc.constantFrom(...runners),
    tokenOffset: fc.integer({ min: -3, max: 2 }),
  }),
);

const anOperation = fc.oneof(
  fc.record({
    kind: fc.constant('grant'),
    runner: fc.constantFrom(...runners),
    duration: fc.constantFrom(...durations),
  }),
  fc.record({
    kind: fc.constant('renew'),
    claim: aClaimSource,
    duration: fc.constantFrom(...durations),
  }),
  fc.record({ kind: fc.constant('release'), claim: aClaimSource }),
  fc.record({ kind: fc.constant('write'), claim: aClaimSource }),
  fc.constant({ kind: 'expire' as const }),
  fc.record({ kind: fc.constant('advance'), ms: fc.integer({ min: 0, max: 40_000 }) }),
);

type Operation = typeof anOperation extends fc.Arbitrary<infer O> ? O : never;
type ClaimSource = typeof aClaimSource extends fc.Arbitrary<infer C> ? C : never;

/** The run of one sequence: the lease, the server's clock, and every claim ever granted. */
function aRun() {
  const clock = createManualClock({ startEpochMs: 1_800_000_000_000 });
  const deps = { clock, ids: createSeededIdGenerator(clock, createSeededRandom(9)) };
  const granted: LeaseClaim[] = [];
  let lease: StageLease = unleasedStage();

  function claimFrom(source: ClaimSource): LeaseClaim {
    if (source.kind === 'given') {
      // Before any grant, the only claim a runner can make is the unleased stage's token.
      return (
        granted[source.index % Math.max(granted.length, 1)] ?? {
          holder: firstRunner,
          fencingToken: lease.fencingToken,
        }
      );
    }
    const value = Math.max(0, lease.fencingToken + source.tokenOffset);
    const fencingToken: FencingToken = parsed(parseFencingToken(value));
    return { holder: source.runner, fencingToken };
  }

  /** Applies one operation; answers the claim it used and whether it was accepted. */
  function apply(operation: Operation): { claim: LeaseClaim; accepted: boolean } | undefined {
    switch (operation.kind) {
      case 'grant': {
        const result = grantLease(lease, deps, {
          holder: operation.runner,
          durationMs: operation.duration,
        });
        if (result.ok) {
          expect(result.value.fencingToken).toBe(lease.fencingToken + 1);
          lease = result.value;
          granted.push({ holder: lease.holder, fencingToken: lease.fencingToken });
        }
        return undefined;
      }
      case 'renew': {
        const claim = claimFrom(operation.claim);
        const result = renewLease(lease, clock, { ...claim, durationMs: operation.duration });
        if (result.ok) {
          lease = result.value;
        }
        return { claim, accepted: result.ok };
      }
      case 'release': {
        const claim = claimFrom(operation.claim);
        const result = releaseLease(lease, clock, claim);
        if (result.ok) {
          lease = result.value;
        }
        return { claim, accepted: result.ok };
      }
      case 'write': {
        const claim = claimFrom(operation.claim);
        return { claim, accepted: checkRunnerWrite(lease, clock, claim).ok };
      }
      case 'expire': {
        const result = expireLease(lease, clock);
        if (result.ok) {
          lease = result.value;
        }
        return undefined;
      }
      case 'advance':
        clock.advanceMs(operation.ms);
        return undefined;
    }
  }

  return { apply, clock, granted, lease: () => lease };
}

const someOperations = fc.array(anOperation, { maxLength: 80 });

describe('leases with fencing tokens', () => {
  it('accepts at most one runner’s writes on a stage at any time', () => {
    fc.assert(
      fc.property(someOperations, (operations) => {
        const run = aRun();
        for (const operation of operations) {
          run.apply(operation);
          const accepted = run.granted.filter(
            (claim) => checkRunnerWrite(run.lease(), run.clock, claim).ok,
          );
          expect(accepted.length).toBeLessThanOrEqual(1);
          for (const claim of accepted) {
            expect(run.lease()).toMatchObject({ status: 'held', ...claim });
          }
        }
      }),
    );
  });

  it('never accepts a token older than the stage’s current one, for any operation', () => {
    fc.assert(
      fc.property(someOperations, (operations) => {
        const run = aRun();
        for (const operation of operations) {
          const tokenBefore = run.lease().fencingToken;
          const outcome = run.apply(operation);
          if (outcome?.accepted === true) {
            expect(outcome.claim.fencingToken).toBe(tokenBefore);
          }
          for (const claim of run.granted) {
            if (claim.fencingToken < run.lease().fencingToken) {
              expect(checkRunnerWrite(run.lease(), run.clock, claim)).toMatchObject({
                ok: false,
                error: { code: 'StaleLease' },
              });
            }
          }
        }
      }),
    );
  });

  it('grants each token once, always above every token before it', () => {
    fc.assert(
      fc.property(someOperations, (operations) => {
        const run = aRun();
        let highest = run.lease().fencingToken;
        for (const operation of operations) {
          run.apply(operation);
          expect(run.lease().fencingToken).toBeGreaterThanOrEqual(highest);
          highest = run.lease().fencingToken;
        }
        const tokens = run.granted.map((claim) => claim.fencingToken);
        expect(tokens).toEqual(tokens.map((_, index) => index + 1));
      }),
    );
  });
});
