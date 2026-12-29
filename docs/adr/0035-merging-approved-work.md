# 35. Merging approved work

- Status: Accepted
- Date: 2026-12-17
- Amended by: [ADR 0057](0057-ticket-keys.md), the message also names the ticket by its key and title

## Context

After a person approves a ticket, its merge stage must bring the work into `main` of the project's repository, which crewboard hosts (ADR 0025). Several workers may run, each activity may run more than once, and git cannot take part in a Postgres transaction. A merge can also conflict, because other tickets were merged while this one was built.

## Decision

**Exactly the approved commit is merged.** The workflow keeps the commit ID that the person's decision named, and git is given that ID, never a branch. If the work changed after the approval, the ticket is blocked instead.

**Merges into one repository run one at a time, in every process.** Each merge first takes a Postgres advisory lock for the project, held until its transaction ends (class 22; the outbox uses 21). It does not wait for the lock inside the transaction. The activity ends the transaction, waits a random part of a second and asks again, so waiting merges hold no database connections.

**A superseded run cannot merge.** Under the repository's lock and the ticket's, the use case checks that the ticket is where its pipeline left it, and that the run and commit are the ticket's latest change. Otherwise it refuses before git runs.

**Every ticket lands as one merge commit.** `git merge-tree` merges without a working tree, `git commit-tree` makes a commit with two parents, even where `main` could fast-forward, and `git update-ref` moves `main` only if it still is the commit that was merged with. If anything else moved it, the attempt fails and the next one merges with the new `main`. The message holds the ticket's and run's IDs, as trailers.

**Merging is idempotent by run.** The outcome is stored in `ticket_merges`, once per run, in the transaction that moves the ticket. `main` moves just before that transaction commits. If the commit fails, the next attempt finds the merge on `main`, by its second parent and its run trailer, and only records it.

**A conflict returns the ticket to build.** `main` is not touched. The ticket goes back to the nearest build stage in a new run, which starts from the `main` it conflicted with, without the earlier work. Its agent gets the list of conflicting files and git's messages as notes: untrusted text, at most 16,000 characters, kept in Postgres and out of events and Temporal's history. The approval is void, so the new work needs its own.

**When attempts run out, `main` has the last word.** The stage's own timeout and retry policy apply. After the last attempt, one more step looks at `main` under the lock. If the merge is there, the ticket is finished. If not, it is blocked.

## Failure modes

| What happens                                     | What crewboard does                                          | How it shows                                                      |
| ------------------------------------------------ | ------------------------------------------------------------ | ----------------------------------------------------------------- |
| The worker dies after `main` moved               | The next attempt finds the merge and records it              | The log line `merge settled`, with the merge commit               |
| git fails, or something else moved `main`        | Retries with the stage's policy, then blocks the ticket      | `ticket.blocked`, with the stage in the reason                    |
| The approved commit is missing                   | Blocks the ticket without retrying                           | The reason says so. Check the repositories volume and its backups |
| The repository or Postgres stays away at the end | Repeats the last step until it can tell whether it is merged | Alert on `giveUpMerge` activities with more than 10 attempts      |

## Consequences

- `main` holds one first-parent merge for each merged ticket.
- A merge holds one database connection while git runs. Each git command has a timeout.
- A commit made by an attempt that failed before `update-ref` stays in the repository, unreachable and harmless.
- Two tickets that change the same lines cost a second build. Their work is never combined without a person seeing the result.
- The worker is still the only writer of `main`, and the server of run branches (ADR 0029).

## Alternatives considered

- **A lock in the worker's memory.** It does nothing once a second worker runs.
- **Only `update-ref`'s check, without a lock.** Safe, but merges that race would use up their attempts.
- **Waiting inside Postgres for the lock.** Each waiting merge would hold one of the worker's few connections.
- **Merging the run's branch.** It may have moved since the person looked at it.
- **Giving the conflicting work to the next build.** An agent could resolve the conflict, but it would start from a commit that is not on `main`. Building again is simpler, and the notes say where the conflict was.
- **Fast-forwarding when possible.** Shorter history, but nothing would mark where a ticket landed.
