# 58. Writing tickets by hand

- Status: Accepted
- Date: 2026-12-29
- Amends: [ADR 0034](0034-starting-ready-tickets.md)

## Context

The API could create a draft, but nobody could change it or mark it Ready, so only tickets from an approved plan were ever built. QA had nothing exact to check a ticket against, and nothing grouped the tickets on a board.

Two people may edit one draft at once. An agent must never start on text that the person who started it did not see.

## Decision

**A ticket's text can change only while it is a draft.** That is its title, description, lane and acceptance criteria. The builder and QA work from the same text, so it is fixed from Ready on. A database trigger holds this for every role.

**Editing and marking Ready both need the revision the person read.** Every edit raises the ticket's `revision`, which is its `ETag`. Both routes need it in `If-Match`:

| Case                                       | Answer                   |
| ------------------------------------------ | ------------------------ |
| No `If-Match`                              | 428                      |
| Someone changed the ticket meanwhile       | 412 `TicketChanged`      |
| The ticket is no longer a draft            | 409 `TicketNotDraft`     |
| Marking Ready before there is a repository | 409 `RepositoryNotReady` |

Both lock the ticket first, so whoever comes second is told, and nothing is overwritten. The web app keeps the person's text and offers to load the new version.

**Marking Ready records `ticket.marked_ready`,** the event a planned ticket gets. The same consumer and workflow start it, once its blockers are done.

**Blockers keep their routes, in any status.** Removing one is the only way to free a Ready ticket whose blocker is stuck. On a draft these routes raise the revision too, so a dialog opened earlier cannot undo the change.

**Acceptance criteria are a list on the ticket:** at most 10, each one line of at most 200 characters, without hidden characters.

**Agents get the criteria at the end of the description.** The server writes the line `Acceptance criteria (N):` and N numbered lines, inside the block that already holds the ticket as untrusted text. A runner of the release before would drop a new field, and its agent would be told to check criteria it cannot see. Version 3 of the builder's and QA's contracts describes this list. Versions 1 and 2 stay as they were.

A criterion is one line and always follows a number. So it cannot start a line of its own and pass for the list's end, a heading or a tag. A description can imitate the list, but when a ticket has criteria, the real list is always the last one.

**Labels belong to a project** and exist while a ticket has them. `Bug` and `bug` are one label, spelled as it was first written. A label has at most 30 characters, a ticket 10 labels and a project 100. Members change them in any status, one at a time, without a revision: agents never see them, and planned tickets are never drafts.

**The board's filter is in the URL,** as in `?label=bug&label=api`, and shows the tickets that have all of these labels. It always says how many tickets it hides. Only moves of shown cards are announced. A card still counts hidden tickets it waits for.

**One new event, `ticket.edited`,** holds the IDs and the names of the changed fields. Like every ticket event it holds no text, and no label names either.

## Locks

Every write takes the project's row first if it needs it, then the ticket's, then the event log's head, as ADR 0057 says. Marking Ready needs no lock on the project. A ticket that is to wait for others locks those with its own, because a move of one of them takes that ticket and then the event log.

The migrations are three files, so that none locks `projects` and `tickets` together.

## Upgrading

1. Run the migrations.
2. Upgrade the worker.
3. Upgrade all servers together, with the web app.

Runners can be upgraded at any time.

**The worker goes first** because one of the release before stops at an event type it does not know. It rolls the batch back and tries again, at most a minute apart. That organization's events wait, those of others go on, and nothing is lost: the upgraded worker continues where the old one stopped.

**The servers go together** because one of the release before cannot read `ticket.edited`. The live feed and the history of an edited ticket fail there. It also changes blockers without raising the revision.

Going back to an older server fails the jobs claimed with version 3 of a contract, as [ADR 0055](0055-telling-agents-about-a-project.md) says of version 2.

## Consequences

- A ticket cannot return to Draft. A mistake found after Ready needs a new ticket or a person's review.
- The history says which fields changed and who changed them, not what they said before.
- A long description with criteria may not fit a small model's context. No limit was added; the agent says so and stops. [Use a local model](../local-models.md#how-long-a-ticket-can-be) says how much fits.
- Tickets still cannot be deleted, and the planner writes neither criteria nor labels.

## Alternatives considered

- **The last edit wins.** One person's text would disappear without a word, perhaps just before an agent starts on it.
- **A new field for the criteria in a runner's job.** Runners of the release before would drop it.
- **Criteria as plain text in the description.** Nothing could count or limit them, or say that some are missing.
- **Labels as part of the draft's edit only.** Planned tickets could never have one.
- **Filtering on the server.** The board already holds every ticket, and it could not say what waits for a hidden one.
