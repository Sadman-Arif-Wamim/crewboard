# 27. Stage jobs and the runner's claim protocol

- Status: Accepted
- Date: 2026-12-16
- Amended by: [ADR 0032](0032-agent-stages-complete-asynchronously.md), [ADR 0037](0037-planner-runs-and-plan-approval.md), [ADR 0043](0043-engines-and-agent-profiles.md)

## Context

ADR 0008 decided that runners hold pipeline stages through leases with fencing tokens, and the domain has had the lease's rules since. Nothing stored a lease yet, and no runner could ask for work. Paired runners (ADR 0026) need a unit of work to claim, endpoints to claim it, keep it and give it back, and a process that does so. The process must survive a server that is down for a while, and must never leave a job held forever when it stops.

## Decision

**A stage job is one attempt at one stage of a ticket's pipeline run.** It lives in `stage_jobs`, scoped by organization under row-level security, with the job's lease on its own row: its status (`queued`, `leased` or `completed`), the last fencing token granted, and, while leased, the lease's ID, holder and expiry. Granting, checking and writing a lease is one row's conditional update. The pipeline workflow creates jobs; until it does, only tests do.

**A job's first token is set when the job is created**, never by a column default. A retry is a new job with the next attempt number, and the workflow starts its token above the previous attempt's last one. A runner that still believes it holds the earlier attempt is then refused on the new job too.

**A runner works a job through four writes,** each authenticated by its credential (ADR 0026), each idempotent with an `Idempotency-Key` (ADR 0014), all under its organization's path (ADR 0020):

1. `POST /v1/orgs/{org_id}/stage-jobs/claim` takes the organization's oldest job that is queued or whose lease ran out, and answers it with its lease: the fencing token, when it expires and `lease_duration_ms`. `204` means nothing is waiting.
2. `POST .../stage-jobs/{job_id}/renew` extends the lease to `lease_duration_ms` from now.
3. `POST .../stage-jobs/{job_id}/release` gives the job back unfinished, with a reason (`shutdown` or `runner_error`), keeping its token.
4. `POST .../stage-jobs/{job_id}/complete` finishes it with an outcome (`succeeded` or `failed`).

**Every write after the claim is fenced.** It sends the token its claim was granted. The use case locks the job, and the shared guard, `withFencedJob`, checks the token in that transaction before anything is written: a token that is no longer the job's gets `409 StaleLease`, a lease that ran out `409 LeaseExpired`, an unknown job `404 StageJobNotFound`, and none of them changes anything. Each save is then a conditional update that names the holder, the token and the time. On the server, every write under a job's path must be registered with `fencedRunnerRoute`, which hands the handler the job and the claimed lease; the server refuses to start with one that is not. A contract test calls each one, as the server's own OpenAPI description lists them, with a stale token.

**Two runners claiming at once never both get a job.** The claim selects the oldest claimable job `FOR UPDATE SKIP LOCKED`: a job one claim has locked is invisible to the other, which takes the next one or answers `204`, without waiting.

**Expiry is judged by the application's clock only.** The claim query and every conditional update take the current time as a parameter from the injected clock, never Postgres's `now()`. The domain and the database then always agree on whether a lease has run out, and tests set the time. Expiry is lazy: nothing sweeps expired leases; the next claim takes over a job whose lease has run out.

**One setting decides how long a lease lasts,** `CREWBOARD_LEASE_DURATION_MS`, 30 seconds unless set, between 1 second and 1 hour. The claim tells the runner the duration, and the runner renews every third of it, so a lease survives two failed renewals in a row.

**Claims, releases and completions are recorded; renewals are not.** `stage_job.claimed`, `stage_job.released` (with its reason) and `stage_job.completed` (with its outcome) carry the organization, project, ticket, run, job, stage, attempt, runner and fencing token, IDs only. Their actor is the runner, a third kind of actor beside a person and a part of crewboard. Which runner worked on which ticket is the audit trail this product is about, so it appears in the ticket's history. A claim happens once per attempt; a renewal every few seconds would flood the log and says nothing new.

**The Agents page shows what each runner is doing.** A runner holding an unexpired lease is `working`, whatever its last-seen time; otherwise it is `offline` after 2 minutes unseen, else `idle`. The runners API adds `current_job`, the job it holds with its ticket's title, or null. Both additions are additive.

**The runner process** (`apps/runner`) pairs on first start, logging the code, and keeps its credential in its own data folder: a `credential.json` that only its own user can read, in a folder only that user can open, written to a new file and renamed into place, so a crash never leaves half a credential. It refuses to start if the file is readable by others or owned by another user. It names itself from configuration, `runner-1` unless set, never from the machine's host name, and its logs leave the host name out. It then claims in a loop: after a claim that found nothing it waits the idle interval, after a failure it backs off exponentially, and every wait has jitter. While a job runs it renews the lease. The job itself is run by a `JobHandler`; until runners can run agents, a placeholder fails every job at once. On `SIGTERM` the shared shutdown helper stops the loop: the handler is told to stop, renewals go on until it returns, and the job is completed if it finished or released for another runner if not. If the server stops accepting its credential, the runner exits and says to delete the credential file and pair again.

## Consequences

- A lease outlives a runner that dies by at most its duration; then another runner claims the job.
- A job's order is its queue time alone. Priorities, and limits on how many jobs one runner holds, come later.
- A runner that loses its lease stops working on the job and writes nothing more for it, even if its work finished.
- Until the pipeline workflow creates jobs, runners find nothing to claim, except in tests.
- The runner image includes git for the agents to come; it runs as an unprivileged user.

## Alternatives considered

- **A separate leases table.** Two rows to keep in step for every write, where one conditional update on the job's row does.
- **Postgres's `now()` in the queries.** The database's clock and the application's would disagree in tests, and could disagree in production.
- **A sweeper that expires leases.** Another process to run, where the next claim can decide expiry as it reads the row.
- **Recording renewals as events.** They would make up most of the log and add nothing to the audit trail.
- **Starting every job's token at 0.** A retry's job would hand out tokens the previous attempt already used.

## Amendment, 2026-12-18: a job belongs to a ticket or a brief

A planner's run (ADR 0037) is a stage job whose subject is a brief. `stage_jobs` gains `brief_id`, `ticket_id` may be null, and a check keeps exactly one of the two. The claim response says which with `kind`, `ticket_id` and `brief_id`, and the job events, now version 2, carry `ticket_id` or `brief_id`. The lease, fencing and completion are unchanged.
