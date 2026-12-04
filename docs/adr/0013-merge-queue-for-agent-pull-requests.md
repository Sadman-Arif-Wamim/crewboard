# 13. A merge queue for agent pull requests

- Status: Proposed
- Date: 2026-12-04

## Context

Agents open many pull requests in parallel. Each one passes CI against `main` as it was when the branch was created, but two pull requests that each pass alone can break `main` when merged one after the other. Agents raise the volume of pull requests, so this happens far more often than with a human team.

## Proposed decision

Merging becomes a pipeline stage backed by a merge queue, built in phase 2.

- Approved pull requests enter the queue, ordered by priority and critical path.
- The queue tests the combination that will actually land: `main` plus the queued pull requests ahead of it, in order. Batches of several pull requests are tested together to save CI time.
- When a batch fails, the queue bisects it to find the culprit. The culprit's ticket returns to its specialist with the failure output, and the rest of the batch proceeds.
- Merges are idempotent and fenced like every other runner write.
- If a repository already uses GitHub's own merge queue, crewboard hands approved pull requests to it instead of running its own.

## Consequences

- `main` stays green even with many agents working at once.
- Merging takes longer, and batching trades a little latency for much less CI time.
- Bisection and requeueing need careful tests, which the deterministic simulation covers.

## Alternatives considered

- **Merging straight after approval.** Breaks `main` under parallel work.
- **Rebasing and retesting each pull request one at a time.** Correct, but too slow once there are many agents.
