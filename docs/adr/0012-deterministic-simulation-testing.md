# 12. Deterministic simulation testing

- Status: Accepted
- Date: 2026-12-04

## Context

The scheduler, leases, retries, gates and the outbox interact under concurrency and failure. The worst bugs appear only under rare orderings: a runner pausing at the wrong moment, an event delivered twice, a human approving while a retry is in flight. Example-based tests rarely hit these orderings, and when production does, the bug cannot be reproduced.

## Decision

`packages/sim` runs the real `app` and `domain` code in a deterministic simulation.

- Every source of nondeterminism comes from one seeded generator: the clock, IDs, randomness, which runner acts next, and when agents finish. Architecture rule 9 in `docs/engineering-standards.md` makes this possible.
- Ports are backed by in-memory adapters. The same contract tests run against the in-memory and the Postgres adapters, so the simulation is faithful to production behaviour.
- Simulated runners and agents follow scripted behaviours, including the recorded sessions the simulated agent replays.
- The simulator injects faults: runners pausing past lease expiry, duplicated and delayed deliveries, agent failures, slow storage, humans approving and rejecting at random moments.
- After every step it checks invariants:
  - no ticket starts before its blockers are done
  - at most one valid lease exists per stage
  - no write with a stale fencing token is accepted
  - every event chain verifies
  - every ticket eventually ends Done or Blocked with a reason (liveness)
- A failing run prints its seed, and `SIM_SEED=<n> pnpm test:sim` replays it step for step.
- Pull requests run a fast batch of seeds; a nightly job runs a much larger batch.

## Consequences

- Concurrency and failure bugs become reproducible, ordinary test failures.
- The in-memory adapters are maintained code with their own contract tests.
- Postgres and Temporal internals are not simulated; integration tests cover them. The simulation tests crewboard's logic, not its dependencies.

## Alternatives considered

- **Property tests on pure functions only.** Valuable, and kept, but they do not explore interleavings across components.
- **Fault injection against a real deployment, Jepsen-style.** Finds real bugs, but runs slowly and cannot replay a failure exactly.
- **Formal models in TLA+.** Complementary rather than a replacement; a model of the lease protocol may be added in phase 2.
