# 32. Agent stages complete asynchronously

- Status: Accepted
- Date: 2026-12-17
- Amended by: [ADR 0050](0050-waiting-clocks-and-a-second-test-run.md), the wait for a runner has an end of its own, and the stage’s timeout covers only the agent’s turn

## Context

Each pipeline stage is an activity of the ticket's Temporal workflow (ADR 0004), but a runner does the work of an agent stage, not the worker. The activity has to wait for that runner, perhaps for an hour, without holding one of the worker's slots. And the two systems that must agree, Postgres and Temporal, share no transaction: a process can die after the runner's completion commits and before Temporal hears of it.

## Decision

**An attempt at an agent stage queues a stage job and leaves its activity open.** The activity creates the job (ADR 0027) and stores the attempt's Temporal task token with it, in one transaction, then tells Temporal it will be completed later. No worker slot is held from then on.

**The outbox ends the activity, never the request.** The runner's fenced completion commits the job, its event and the event's outbox row together, and the request never calls Temporal. The outbox consumer `stage-job-completer`, in the worker's dispatcher (ADR 0021), reads the job and completes or fails the activity by its token. If the worker dies or Temporal is away, the event is delivered again. The API server therefore needs no connection to Temporal.

**Delivering twice completes nothing twice.** A task token names one attempt of one activity. Once that attempt has ended, whether by an earlier delivery, a timeout or the end of the workflow, Temporal answers "not found", and the consumer treats the event as handled. Every other error is thrown, so the event is delivered again.

**What a job's end means is decided in the application layer,** by one function from the job to a verdict:

- Passed: the run succeeded. A build that changed nothing has not passed. A QA run may have.
- Returned: QA's tests failed or ran out of time. The stage is decided, and the ticket goes back (ADR 0033).
- Failed: anything else. The attempt fails, and Temporal retries it with the stage's own policy, unless another attempt would only fail again, such as when the job is invalid.

Only the reason's code reaches Temporal's history, never text from an agent or a test.

**A job whose lease ran out is abandoned, not handed on.** This changes ADR 0027, where the next claim took over the same job. Now the next claim that meets an overdue job marks it `abandoned` and records `stage_job.abandoned`. That event fails the waiting attempt, and the retry queues a new job, whose fencing token starts where the old one ended, so its first lease is above every lease the old job gave. The old runner's late writes are refused on both jobs. A job given back with `release` is still queued again as it is.

**A new attempt first settles the last one.** If its job is still open, the job is abandoned as `superseded`. If its job had already passed or returned the ticket, for example because the result committed just as the attempt timed out, that verdict stands and no job is queued.

**The stage's timeout covers the whole attempt,** the wait for a runner included. Nothing sends heartbeats: the lease does their work while a runner holds the job, and nobody could send them while it is queued. This replaces the heartbeats of ADR 0004 for agent stages.

## Consequences

- A completion reaches the workflow within moments, but after the runner's request was answered.
- Expiry stays lazy. When no runner is claiming, an overdue job waits for the stage's timeout, which no runner could have shortened anyway.
- If a worker dies after Temporal started an attempt and before the job was committed, that attempt waits for its whole timeout.
- A database fault while queueing a job uses up one of the stage's attempts.
- A completion that cannot be delivered holds back its organization's later events, as any consumer's failure does. The outbox lag metric shows it (ADR 0022).
- A task token is kept in Postgres. It lets its holder end one attempt through Temporal's API, so it is never logged or sent to a runner.

## Alternatives considered

- **Completing the activity in the runner's request.** The simplest path, but a crash after the commit would lose the completion. It would need the outbox as well.
- **An activity that polls the job.** It survives crashes, but holds a worker slot, or a timer and a query, for every waiting ticket.
- **A signal to the workflow.** Durable too, but the workflow would then rebuild timeouts and retries that activities already have.
- **Keeping the takeover of a job whose lease ran out.** The attempt would go on under another runner, unseen by the workflow, and the stage's retry limit would not count it.
