# Phase 1: a working slice

- Dates: 2026-12-07 to 2026-12-19

Phase 1 had one goal: a one-paragraph brief becomes merged commits in a local repository. A person approves the plan and every change, and agents do the rest. Every agent is simulated, so no model, API key or account is used anywhere.

## What was built

- **Events.** Versioned event schemas with upcasters, an outbox dispatcher in the worker and a live feed over server-sent events.
- **Projects and tickets.** A local git repository per project, started empty or from a seed, tickets with dependencies, and a live board with a detail panel.
- **Runners.** Pairing with a code, leases with fencing tokens, a git workspace per run, agents over ACP, and the run's branch pushed and tested.
- **Agents' access.** A short-lived capability token per run and an MCP server with the board's tools.
- **Pipelines.** A Temporal workflow per ticket with build, QA, human review and merge stages, started when a ticket is ready.
- **Planning.** A brief, a planner run that proposes tickets, and a person's approval of exactly that plan.
- **Watching.** A live view of each run, and one trace from a request through the runs it starts.
- **The gate.** An end-to-end test pairs a runner with the Compose stack and takes the demo's brief to five merged tickets, one of which fails its tests once and passes on the retry. The [demo script](../demo) walks the same path.

## Decisions that changed

- **JWTs instead of Biscuit.** The spike on capability tokens chose short-lived EdDSA JWTs ([ADR 0011](../adr/0011-capability-tokens-for-agents)).
- **Runners never mount the repositories.** They fetch each job's repository through the API as a git bundle and push the run's branch back the same way ([ADR 0028](../adr/0028-runners-fetch-repositories-as-bundles), [ADR 0029](../adr/0029-runs-push-their-branch-as-a-bundle)).

## What's left

- Deterministic simulation of scheduling and leases ([ADR 0012](../adr/0012-deterministic-simulation-testing)) is not built.
- Tests and agents run on the runner's machine without container isolation.
- A ticket created by hand has no way to be marked ready; tickets from an approved plan are ready at once.
