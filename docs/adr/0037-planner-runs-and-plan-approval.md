# 37. Planner runs and plan approval

- Status: Accepted
- Date: 2026-12-18
- Amended by: [ADR 0049](0049-run-limits-and-usage.md) and [ADR 0050](0050-waiting-clocks-and-a-second-test-run.md), a planner’s time is its role’s limit, and its wait has an end of its own

## Context

People describe what they want in a few paragraphs, not as a dependency graph of tickets. An agent can read the repository and split that into tickets, but its plan is agent-written, untrusted input: it may be malformed, huge, cyclic, or try to smuggle instructions through titles. Nothing it proposes may reach the board until a person has seen exactly that plan and approved it.

## Decision

**A brief is a person's request, planned by a planner run.** `POST /v1/orgs/{org_id}/projects/{project_id}/briefs` stores a title (1 to 200 characters) and text (1 to 20,000) and records `brief.submitted`. A project whose repository is not ready refuses with `RepositoryNotReady`. A brief is `planning`, then `proposed`, then `approved` or `rejected`, or `planning_failed`; each state carries only its own columns.

**A planner run is a stage job like any other.** The worker's `planner-starter` outbox consumer starts the `planBrief` workflow, whose ID is `brief-<brief_id>`, so a brief is planned once. It reads `main`'s tip and queues a job of stage `plan` whose subject is the brief instead of a ticket (the amendment to ADR 0027): the same claim, lease, fencing and capability token, completed asynchronously through `stage-job-completer` (ADR 0032). Up to three attempts, each with an hour, the wait for a runner included; when all end without a plan, the brief becomes `planning_failed`. The runner reads the brief through the fenced `GET …/stage-jobs/{job_id}/brief`, gives it to the agent in a marked block, and commits, pushes and tests nothing.

**The planner proposes through `propose_plan`,** an MCP tool only a planner's capability carries; a ticket's run never sees it, and a planner sees no ticket tools. The plan is `{ tickets: [{ key, title, description, lane, blocked_by }] }`, at most 50 tickets, 10 blockers each and 256 KiB. The domain checks it whole and returns every problem at once, with its path: size limits first (and only those, when one fails, so oversized input is never walked), then shape, keys, duplicates, unknown or self blockers, unknown lanes, invisible or bidirectional characters in titles, and cycles. An invalid plan is a tool error listing them; the call's allowed decision is still recorded. A valid plan becomes the brief's latest proposal, numbered under the brief's lock, and records `plan.proposed`. Proposing again replaces what a person may approve.

**A runner's success needs a proposal.** Completing a planner's job as succeeded without one is refused with `PlanNotProposed`; the runner then completes it as failed, so the workflow tries again.

**A person approves exactly the proposal they saw.** Approve and reject name the proposal ID; one that is no longer the latest is refused with `ProposalSuperseded`, like a review naming its commit (ADR 0036). Only a signed-in person may decide. Approval locks the project, then the brief, and in one transaction creates every ticket as a draft, adds the plan's edges, makes every ticket Ready and records `plan.approved`, `ticket.created`, `ticket.blocker_added` and `ticket.marked_ready`. The plan's edges join only new tickets, so an acyclic plan keeps the project's graph acyclic. The pipeline starter (ADR 0034) then starts the tickets that wait for nothing. Rejection keeps the person's reason on the brief and is final.

**Words stay in Postgres.** Events hold IDs only. The brief's text, the plan and a rejection's reason live in `briefs` and `plan_proposals`, and are parsed again on every read.

## Failure modes

| What happens                                  | What crewboard does                                   | How it shows                              |
| --------------------------------------------- | ----------------------------------------------------- | ----------------------------------------- |
| The planner proposes an invalid plan          | Stores nothing; answers every problem                 | A tool error; `tool_call.decided` allowed |
| The planner finishes without proposing        | Refuses the success; the job fails and is tried again | `PlanNotProposed`, then a new job         |
| No attempt produces a plan                    | Marks the brief `planning_failed`                     | `brief.planning_failed`                   |
| A person approves a plan the planner replaced | Refuses the decision                                  | 409 `ProposalSuperseded`                  |
| The approval's transaction fails part way     | Creates nothing                                       | The brief stays `proposed`                |
| `brief.submitted` is delivered twice          | Joins or finds the one workflow                       | Nothing                                   |

## Consequences

- A plan reaches the board only through a person's approval of that exact plan.
- `stage_jobs.ticket_id` may be null; a job has a ticket or a brief, never both. The job and tool-call events are version 2, with `ticket_id` or `brief_id`.
- The claim response gains `kind` and `brief_id`, a change made before any release.
- The Agents page leaves planner jobs out of `current_job`, which names a ticket.

## Alternatives considered

- **Planning in the server, synchronously.** An agent run takes minutes and needs a runner's workspace.
- **Storing every proposal as tickets in Draft.** People would have to clean up rejected plans, and a stale plan could be half approved.
- **A strict JSON Schema on the tool.** The SDK would stop at the first problem, and the agent would fix one problem per call.
- **A separate job table for planners.** It would duplicate the lease, fencing and completion paths that runners already trust.
