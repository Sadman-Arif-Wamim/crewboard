# 4. Temporal for ticket pipelines

- Status: Accepted
- Date: 2026-12-04
- Amended by: [ADR 0032](0032-agent-stages-complete-asynchronously.md), [ADR 0033](0033-ticket-pipeline-workflow.md)

## Context

A ticket moves through a pipeline: build, test, QA, human review, merge. A stage can run for half an hour; a human gate can wait for days. Runners disappear when a laptop sleeps, servers restart during deploys, and agents fail and need retries. The state of every ticket must survive all of this, and it must be possible to see where each one is and why.

## Decision

Each ticket runs as one Temporal workflow, using the Temporal TypeScript SDK.

- Each pipeline stage is an activity with its own timeout and retry policy.
- A human gate is a signal the workflow waits for, with a deadline.
- Running agents report progress through heartbeats; a missed heartbeat fails the activity so it can be retried.
- A workflow keeps the pipeline version it started with.
- The Temporal server stores its data in the same Postgres instance as crewboard, in its own database.

## Consequences

- Timers, retries, waits for people and run history come from Temporal instead of being hand-built.
- Workflow code must be deterministic: no direct clock reads, randomness or I/O inside workflows. All of that goes in activities.
- Changing a workflow that already has runs in flight needs Temporal's versioning, which every contributor touching the worker must learn.
- One more service to run, though it adds no new database.

## Alternatives considered

- **A job queue such as pg-boss or BullMQ.** Simpler to start, but timers, human waits, cancellation and run history would all be built by hand.
- **A home-made state machine driven by cron.** Fragile under restarts and hard to observe.
- **Younger durable-execution tools such as Restate or DBOS.** Promising, but with fewer production examples and less documentation to learn from.
