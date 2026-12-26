# 50. Waiting, the clocks around a run, and a second run of failed tests

- Status: Accepted
- Date: 2026-12-24
- Amends: [ADR 0032](0032-agent-stages-complete-asynchronously.md), [ADR 0033](0033-ticket-pipeline-workflow.md), [ADR 0037](0037-planner-runs-and-plan-approval.md), [ADR 0043](0043-engines-and-agent-profiles.md), [ADR 0048](0048-planner-and-qa-with-small-models.md)

## Context

A stage's `timeout_minutes` was the timeout of its Temporal activity, and included the wait for a runner. A team that switched its runner off for the night found its tickets blocked, with "did not finish in time". And since the agent's turn had the same timeout, it was a matter of luck which of the two ended a run.

In CI a QA run changed nothing, and its tests failed on a commit whose tests had just passed. The ticket went back to a build that had nothing to change, failed three times for that, and was blocked.

## Decision

**A stage may wait seven days for runners, in all.** The wait is counted over every attempt at the stage: the time each job was queued, and the time its lease has been overdue. It is separate from `timeout_minutes`, which now limits only the agent's turn. A timer in the workflow runs beside the attempts. When it fires, an activity adds up how long the stage's jobs have really waited, and the timer is set again if some of the wait is left or if a runner is at work. When the wait is used up, the ticket is blocked with "No runner took the build stage's work within 7 days.", and with the engines it needs when no paired runner has any. A brief's planner waits the same way.

**The clocks around a run are in order,** so that a healthy run is ended only by its own limits. With the default pipeline:

| Clock                               | Who keeps it | What it covers                                                                                     | Default for a build   |
| ----------------------------------- | ------------ | -------------------------------------------------------------------------------------------------- | --------------------- |
| The agent's turn                    | The runner   | The smaller of the role's limit and `timeout_minutes`                                              | 60 minutes            |
| The whole run                       | The runner   | The turn, the setup, the push and up to two runs of the tests, each step with a timeout of its own | Within the next clock |
| The take-back of a job              | The server   | The role's time limit, plus what the runner's settings allow beside the turn                       | About 5 hours         |
| The attempt's `startToCloseTimeout` | Temporal     | Seven days of waiting, plus the longest run that any settings allow                                | A little over 9 days  |

**The runner says how much time its settings allow beside the turn.** An operator may raise the tests' timeout to 24 hours, and the server does not know that. So each claim says it, in `beside_turn_ms`: two starts, two runs of the tests, and more fetches, pushes and git commands than any run makes, each at its own timeout. The server accepts at most 52 hours, which is more than the largest settings add up to, and assumes all of it for a runner that does not say. From the claim on, no renewal moves the lease past the take-back. So a runner that hangs but still renews loses its job, and the stage gets another attempt.

**The board says when work waits, and why it is blocked.** A ticket in progress or in QA with no runner shows "Waiting for a runner", or "Waiting for a runner with: alt-sim". A blocked ticket's reason is a sentence without codes, such as "The build stage failed 3 times, the last time because its tests failed." The card shows it, cut if it is long, and the panel shows all of it at the top. The brief's page shows why the planner's last attempt ended.

**When a check changed nothing, its failed tests run once more.** The runner does this in the same job, only when all of these are true:

- it is a QA job, and its agent changed nothing;
- its tests failed or ran out of time;
- the tests of an earlier run passed on exactly this commit. The server knows that, and says so with the claim, in `base_tests_passed`.

The workspace is first put back to the commit, ignored files included. If it cannot be, the first answer stands. If the tests pass, the stage passes, and the run page says that they failed once and then passed on the same commit, with the output of both runs. If they fail again, the ticket goes back to the build as before. The agent does not run again: it would cost as much as the first time and says nothing about the tests. A pipeline that tests only in QA has no earlier pass, so nothing changes for it.

**Workflows that already run replay as they were.** The new steps are behind one `patched` marker, `separate-wait`, and the workflow of a brief also needs `waitMs` in its input. A ticket or a brief that was started earlier keeps its old clocks to its end.

## Consequences

- A ticket may stay in progress for a week with nobody working on it. The board says so.
- The wait is a little inexact. A job that a runner gave back counts from when it was first queued, so its first run is counted as waiting too. The overdue time of a job that is then abandoned is no longer counted.
- A runner that hangs and renews is found out only after hours. One that dies is found out when its lease runs out, as before.
- Tests that fail now and then can pass a stage. The run page says so, but nothing counts how often it happens.
- The second run does not repeat an install that the agent made. A project's own setup command does run again ([ADR 0054](0054-installing-a-projects-dependencies.md)). A test command has to work from a clean checkout, as it does after a build.
- The board learns that a job was claimed at its next read of the ticket, at most a minute later.
- Someone who used `timeout_minutes` to end a long wait has to wait seven days now.

## Alternatives

- **Seven days for each attempt,** with `scheduleToStartTimeout`. Temporal starts the activity at once, since the worker is what takes it, so that timeout never sees the wait. And three attempts would make three weeks.
- **A timeout for the run in the server's own configuration.** It would have to be kept in step with every runner's settings by hand.
- **Running QA's agent again.** It costs a whole run and usually answers the same.
- **Running failed tests again everywhere.** After a change, a failure is most likely the change's. Trying again would hide tests that the work made unreliable.
- **Sending the ticket back with a note that the tests may be unreliable.** The build still has nothing to change, and fails for that.
