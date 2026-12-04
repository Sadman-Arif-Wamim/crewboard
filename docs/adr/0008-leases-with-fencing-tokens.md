# 8. Leases with fencing tokens

- Status: Accepted
- Date: 2026-12-04

## Context

A runner claims a pipeline stage with a lease and renews it with heartbeats. Runners pause in ways no timeout can rule out: a laptop sleeps, a process stalls, a network partitions. When the lease expires, the stage is handed to another runner. If the first runner then wakes up and reports its old result, it overwrites newer work. Timeouts alone cannot prevent this, because the paused runner does not know it has paused.

## Decision

Every lease carries a **fencing token**, a number that only ever increases for that stage.

- Granting a lease increments the stage's fencing token in the same transaction that records the holder and expiry.
- Every runner write (progress, artifacts, completion) includes the token. The server applies the write with a conditional update on the current token, in the same transaction as the write. A stale token gets `409 StaleLease` and changes nothing.
- Artifacts uploaded to object storage stay invisible until a fenced write commits them.
- Lease expiry is judged by the server's clock only. Runner clocks are never trusted.
- Leases are short and renewed often; exact durations live in configuration and are tuned from load tests.
- The run's capability token (ADR 0011) embeds the fencing token, so agents' MCP tool calls are fenced too.

## Consequences

- A zombie runner can never overwrite newer work, whatever its pause.
- Every runner-facing endpoint must check the token. A shared guard enforces it, and a contract test calls every such endpoint with a stale token.
- The deterministic simulation (ADR 0012) injects "pause past lease expiry" faults and asserts that no stale write is ever accepted.

## Alternatives considered

- **Timeouts only.** Unsafe for the reason above.
- **A distributed lock service, such as Redlock on Redis.** Another service to run, and still unsafe without fencing.
- **Rejecting results by run ID only.** Does not handle the same runner reacquiring a stage after losing it.

A formal model of the lease protocol in TLA+ may be added in phase 2 to check it beyond simulation.
