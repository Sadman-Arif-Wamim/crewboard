# 34. Starting ready tickets

- Status: Accepted
- Date: 2026-12-17
- Amended by: [ADR 0058](0058-writing-tickets-by-hand.md), a person marks a draft Ready

## Context

A ticket's pipeline must start by itself once the ticket is ready and everything it waits for is done, and never before. The domain already decides this: its ready set holds the `Ready` tickets whose blockers are all `Done`. What is missing is who asks, when, and how a ticket starts only once when events are delivered at least once (ADR 0021).

## Decision

**An outbox consumer, `pipeline-starter`, starts pipelines.** `ticket.marked_ready`, `ticket.unblocked` and `ticket.blocker_removed` make it check that ticket. `ticket.done` makes it check the tickets that wait for that one. It loads those tickets, their blockers and the statuses of both, and starts each ticket that the domain's ready set includes.

**`ticket.done` is a new event, recorded when a ticket reaches Done.** It is the last event of every finished ticket, whatever its pipeline. In a pipeline with a merge stage it commits with the merge's record, after `main` has moved (ADR 0035). `ticket.approved` says that a person approved the ticket. Dependents wait for `ticket.done`, so they start from a `main` that already holds their blocker's merge.

**The workflow ID is the ticket ID.** Temporal runs one workflow per ID at a time, so a redelivered event joins the pipeline that is running. An ID whose workflow has closed may be used again, because a blocked ticket must be able to start once it is unblocked. An event redelivered after that finds the ticket no longer `Ready` and starts nothing.

**The first step checks again.** `startWork` reads the blockers while it holds the ticket's lock. If one was added after the consumer looked, the pipeline stops without touching the ticket, which starts when that blocker is done.

## Consequences

- Nothing polls for ready tickets. A ticket starts as soon as the outbox delivers its event, and the order of deliveries does not matter.
- If Temporal is away, the event is delivered again later, and holds back its organization's later events until then. The `crewboard.outbox.lag_seconds` metric shows it (ADR 0022).
- A ticket made ready again in the moment its last workflow is still closing joins that workflow, and does not start. Nothing can unblock a ticket yet. The route that will must not do so before the pipeline has closed.
- No route marks a ticket ready yet. Approving its plan will.

## Alternatives considered

- **Checking dependents on `ticket.approved`.** Approval comes before the merge, so a dependent could start from a `main` without its blocker's work.
- **Polling for ready tickets.** Adds a delay and a query that runs when nothing has changed.
- **Starting dependents from the finished ticket's workflow.** The workflow could end between finishing the ticket and starting them, and it would need to know the graph.
- **Refusing to reuse a workflow ID.** A blocked ticket could never run again.
