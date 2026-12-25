# 36. The human review gate

- Status: Accepted
- Date: 2026-12-17
- Amended by: [ADR 0052](0052-downloading-repositories.md), diffs share the git slots with downloads too

## Context

Every pipeline ends with a person's approval (ADR 0033), and the merge stage merges exactly the commit they approved (ADR 0035). Until now a decision reached the workflow only as a Temporal signal, and the server, which people talk to, has no Temporal connection. A person also needs to see what they approve: a diff of an agent's work, which is untrusted text and can be large. Decisions must never count for work the person did not see.

## Decision

**The workflow opens a review record.** At each human stage, the workflow makes a review ID (a UUIDv7, from its own deterministic time and randomness) and asks a use case to open a `ticket_reviews` row for it: the stage, the run, the work's commit and its base commit, where the ticket's work left `main` (or the `main` it rebuilt from after a conflict). Opening is idempotent by ID. A ticket has at most one open review; opening one closes the last, and blocking the ticket closes it too. Workflows that started before this record replay their old path, behind the `review-records` patch.

**A decision names the commit the person saw.** The diff response names its commit, and approve and request-changes send it back. The use case refuses a decision on any other commit (`ReviewCommitMismatch`), on a review that is no longer open (`ReviewClosed`), and on a review that does not exist yet (`ReviewNotFound`), so nobody can decide before the pipeline asks. Sending the same decision again answers as the first did. Only a signed-in person can decide; a runner's credential and an agent's token are refused.

**A decision reaches the workflow through the outbox.** The decision and its `ticket.review_decided` event commit in the request's transaction. The worker's `review-signaller` consumer signals the ticket's workflow, whose ID is the ticket's (ADR 0034), with the review ID, the decision and the person. Delivery is at least once: the workflow keeps the first decision per review and ignores decisions on reviews it is not waiting for. A pipeline that has ended counts as delivered.

**The comment stays in Postgres.** A request for changes carries a comment of 1 to 4,000 characters. It is stored on the review, never in events or Temporal's history, and becomes the next build's notes, untrusted text like QA's findings (ADR 0033).

**The diff is computed within limits.** The server runs `git diff --no-color --no-ext-diff --no-textconv -M` from the base commit to the work's commit through `packages/git`, first with `--numstat -z`, then as a patch. git may print at most `CREWBOARD_DIFF_MAX_BYTES` (512 KiB by default, 4 MiB at most); a larger change is answered with its files' statistics only. It may run for `CREWBOARD_DIFF_TIMEOUT_MS` (10 seconds by default). A diff takes one of the git slots bundles and run branches share, and answers 503 with `Retry-After` when none is free.

**The board shows the diff only as text.** Paths, patches, summaries and comments are React text nodes, never HTML. Bidirectional controls, zero-width characters and other invisible characters are shown by name, such as `⟨U+202E⟩`, with a warning on the file. The decision buttons sit right beside the diff. A click turns them pending at once; they say "Approved" or "Changes requested" only once the server has recorded the decision. A ticket waiting for review carries the board's one "needs you" accent.

## Failure modes

| What happens                                      | What crewboard does                                            | How it shows                                                    |
| ------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------- |
| The worker is down when a person decides          | The event waits in the outbox and is signalled once it is back | The ticket stays in review; the outbox backlog                  |
| A signal is delivered twice                       | The workflow keeps the first decision for the review           | Nothing                                                         |
| The work changed after the diff was read          | Refuses the decision                                           | 409 `ReviewCommitMismatch`; the board says so                   |
| The diff is too large, or git is slow or busy     | Lists the files without patches, or answers 503 to try again   | `complete: false`; 503 `ReviewDiffBusy` or `ReviewDiffTimedOut` |
| The review's commits are gone from the repository | Refuses the diff                                               | 409 `ReviewDiffUnavailable`                                     |

## Consequences

- People decide in the board, and the server still never talks to Temporal.
- Each review is a row: who decided what, on which commit, and when, is kept for audit.
- A decision takes effect once the outbox delivers it, usually within a second.
- The committed history `ticket-pipeline-v3.json` covers the new path; v1 and v2 still replay.

## Alternatives considered

- **Signalling from the server.** It would need a Temporal connection, and a crash between the commit and the signal would lose the decision.
- **Decisions without a record, matched by stage name.** A late decision could count for a later visit to the same stage.
- **Accepting decisions before a review opens.** The person could not have seen the work the pipeline will wait on.
- **Rendering the diff as HTML with highlighting.** One escaping bug would run an agent's text in a person's session.
- **Computing the diff in the worker.** The server already serves the repositories to runners, and the board asks it.
