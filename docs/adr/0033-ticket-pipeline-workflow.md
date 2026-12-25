# 33. The ticket pipeline workflow

- Status: Accepted
- Date: 2026-12-17
- Amended by: [ADR 0034](0034-starting-ready-tickets.md), ready tickets start by themselves
- Amended by: [ADR 0035](0035-merging-approved-work.md), a merge stage merges the approved commit, and no longer blocks the ticket
- Amended by: [ADR 0036](0036-human-review-gate.md), a human stage opens a review record, and decisions arrive through the outbox
- Amended by: [ADR 0048](0048-planner-and-qa-with-small-models.md), the default pipeline runs the tests after QA too
- Amended by: [ADR 0050](0050-waiting-clocks-and-a-second-test-run.md), a check that changed nothing runs its failed tests once more before the ticket goes back to the build, and a blocked ticket says why in plain words

## Context

ADR 0004 runs each ticket as one Temporal workflow. Building it leaves questions open: which pipeline a ticket follows, how stages map to ticket statuses, what happens when QA or a person sends work back, where each stage starts from, and how the ticket's status stays governed by the domain (architecture rule 1) when a workflow drives it.

## Decision

**A ticket keeps the pipeline it starts with.** The workflow's first step takes the commit `main` points to as the ticket's base commit, and reads `.crewboard/pipeline.json` there, or uses the default pipeline. The planned stages are then part of the workflow's history. An invalid file blocks the ticket, with the problems as the reason.

**Stages map to statuses by role.** An agent stage named `qa` checks the work and is `InQa`. Every other agent stage builds and is `InProgress`. A human stage is `InReview`. Two new transitions let pipelines leave QA out or build again later: `submitForReview` and `resumeWork`. The ticket is `Done` after its last stage, on the approval of the last person who gave one, so every pipeline needs a human stage.

**The workflow never sets a status.** It asks use cases to bring the ticket to its next stage, each in one transaction, with the domain's transitions. A use case that finds the ticket already there changes nothing, so a step can be delivered twice. One that finds the ticket somewhere else refuses, and the workflow ends without touching it.

**The database refuses a status change the domain does not allow.** The application role could not write `status` at all until now. It needs to, so a trigger on `tickets` checks every change against the allowed pairs, for every role, the table's owner included. Constraints tie the run, the approver and the block reason to the status. An integration test compares the trigger's pairs with the domain's, and tries a forbidden jump directly in SQL.

**Each stage starts from the work so far.** A job names its base commit and, when a run of the ticket made that commit, the run. The bundle a runner fetches then also holds that run's branch, and the base commit may be on it as well as on `main` (this extends ADR 0028). The base moves on only when a stage passes with a change. The runner reads the stage's test command from the commit where the ticket's branch left `main`, not from the agent's work, so an agent cannot weaken the check on its own change.

**QA returns the ticket; it does not retry.** When QA's tests fail, the ticket goes back to the nearest build stage before it. The next build's agent gets what QA found as notes: untrusted text, marked as a report in its prompt. The notes are stored with the job and never enter Temporal's history. After three returns in a row, the ticket is blocked.

**A person's decision names the stage and the commit it is about.** It is a signal, and counts only while that commit is the ticket's latest work, so a late approval cannot pass newer work. One that arrives just before its stage begins is kept. A request for changes sends the ticket back to the nearest build stage before. When the deadline passes, the ticket is blocked.

**A stage that has used all its attempts blocks the ticket,** with the reason, and ends the ticket's open jobs. Until crewboard can merge, so does a merge stage: the work is approved, but calling it done would be false.

**Workflow code is bundled when the image is built.** The worker loads the bundle named by `CREWBOARD_WORKFLOW_BUNDLE_PATH`, which its image sets. Without it, as in development, the worker bundles the source as it starts. The startup log line says which. A replay test runs today's workflow against a committed history, recorded with fake identities, so a change that would break tickets in flight fails before it merges.

## Consequences

- Changing the pipeline file affects only tickets started later.
- Nothing starts a pipeline yet, and no route sends a decision. The scheduler and the review gate come next.
- A pipeline may build again after its last human stage. Its ticket is then done on an approval of earlier work. People who want to approve the final work put the human stage last.
- Every transition change needs a migration for the trigger, as well as the domain's code.
- QA can fail a ticket only through its test command. Its agent has no verdict of its own yet.
- A blocked ticket's pipeline is over. Unblocking it makes it ready to start again from `main`.
- A changed workflow must replay old histories, with Temporal's `patched` where it differs.

## Alternatives considered

- **Reading the pipeline file again at each stage.** A change on `main` would alter tickets halfway through, and an agent could change the rules for its own work.
- **Trusting the application alone with the status.** One careless query would break rule 1, with nothing to notice it.
- **A table of allowed transitions instead of a trigger's list.** Rows can be changed by mistake; a function changes only in a reviewed migration.
- **Treating a QA failure as a failed attempt.** Running the same check again on the same work would not fix it.
- **Marking an approved ticket done without merging.** It would unblock the tickets that wait for it, whose work would start from a `main` without it.
