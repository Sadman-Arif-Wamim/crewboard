# 38. Members read run progress

- Status: Accepted
- Date: 2026-12-19
- Amends: [ADR 0023](0023-live-event-feed.md)
- Amended by: [ADR 0049](0049-run-limits-and-usage.md), the run page shows what a run used, why it failed and what its tests printed

## Context

Runners store what an agent reports as progress entries: messages, thoughts, tool calls and plans, up to 2,000 per job and 8 KiB each (ADR 0029). Until now only the runner could write them and nobody could read them. People watching a ticket or a brief need to see what the planner or the agent is really doing, while it does it, and open the run's trace when something looks wrong. Every word in an entry is written by an agent, so it is untrusted.

## Decision

**Members read a run and its jobs' progress.** `GET /v1/orgs/{org_id}/runs/{run_id}` lists the run's jobs in the order they were queued, each with its stage, attempt, status, the runner holding its lease, when the lease was granted (`stage_jobs.leased_at`) and when it ended. `GET …/runs/{run_id}/jobs/{job_id}/progress?after=&limit=` pages a job's entries by `seq`, at most 200 at a time, with `job_ended` once the job has completed or been abandoned. A brief names its planner's run as `planner_run_id`, and `GET …/projects/{project_id}/briefs` lists a project's briefs newest first, so a person can get back to one.

**Live progress is a resumable stream like the feed.** `GET …/runs/{run_id}/jobs/{job_id}/progress/stream` sends each entry as a server-sent event whose `id` is its `seq`, resuming after `Last-Event-ID` or `after`, from the first entry by default. Once the job has ended and every entry is sent it sends `event: done` and closes, so the client stops reconnecting. It shares the feed's heartbeat, byte cap, drain timeout, read slots and membership re-check: one implementation serves both.

**A trigger notifies `crewboard_progress`.** Each insert into `stage_job_progress` notifies the organization's ID. The server's one listening connection listens on both channels; a progress notification wakes progress streams only, and an outbox notification wakes both, so a stream sees its job end promptly. As with the feed, a notification is only a hint, and the stream reads Postgres again.

**The server builds each job's trace link.** A queued job keeps the trace ID it was queued under (`stage_jobs.trace_id`). With `CREWBOARD_TRACE_URL_TEMPLATE` set, such as `http://localhost:16686/trace/{trace_id}`, each job has a `trace_url`; without it, none. The template must hold `{trace_id}` exactly once and make an http or https URL, or the server does not start.

**Agent words are text.** The board shows titles, descriptions, messages and tool calls as text nodes only: no HTML, no Markdown, no links made from them. Only the server's `trace_url` is a link, opened with `rel="noopener noreferrer"`. A long session is drawn as a windowed list, so 2,000 entries cost a few dozen rows of the page.

## Failure modes

| What happens                                 | What crewboard does                           | How it shows                      |
| -------------------------------------------- | --------------------------------------------- | --------------------------------- |
| A notification is lost or the listener drops | Reconnects and wakes every stream             | Entries arrive a moment late      |
| The client disconnects mid-session           | Resumes after the last `seq` it saw           | Nothing is shown twice or skipped |
| A person loses membership while watching     | Ends the stream at the next send or heartbeat | The stream closes                 |
| An entry holds HTML or a script              | Shows it as text                              | The markup is visible, never run  |
| No trace viewer is configured                | Sends `trace_url: null`                       | The run view shows no trace link  |
| A job's progress is asked of another run     | Refuses                                       | 404 `StageJobNotFound`            |

## Consequences

- `stage_jobs` gains `leased_at` and `trace_id`, set by the claim and the queueing; jobs queued before this change have neither.
- The feed's stream is now a generic resumable stream over a source of items; the event feed is one source and a job's progress another.
- The progress stream sends from the first entry by default, unlike the event feed, which starts after the latest event: a person opening a run wants its whole session.
- The board's live views follow the org feed for run and brief changes, and a job's stream for its entries; neither invents activity between them.

## Alternatives considered

- **Progress as events in the event log.** Thousands of entries per run would crowd the log that every consumer and the feed read.
- **Polling the progress page.** It would be late by its interval and would cost a query per viewer per interval even when nothing happens.
- **One stream for a whole run.** A run's jobs are attempts, one at a time; a stream per job ends cleanly with its job.
- **Storing the trace URL.** The viewer's address belongs to the deployment and can change; the trace ID does not.
