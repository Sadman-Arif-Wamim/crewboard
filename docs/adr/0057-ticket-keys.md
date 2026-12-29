# 57. Ticket keys

- Status: Accepted
- Date: 2026-12-28
- Amends: [ADR 0035](0035-merging-approved-work.md)

## Context

People could name a ticket only by its title, which may change and need not be unique, or by a UUID, which nobody says aloud. The commits crewboard makes named it by the UUID too, so a project's history said nothing about its work.

Servers of two releases run side by side during an upgrade. The older one creates tickets without knowing about keys.

## Decision

**A ticket's key is its project's key and its number in the project,** such as `DEMO-12`. Only the number is stored. Numbers start at 1 and are never used twice, because tickets cannot be deleted. Numbers may be left out. The key is for people: URLs, events, branches and requests keep the ticket's ID.

**The database gives the number.** A trigger on `tickets` raises `projects.last_ticket_number` for each new row, whatever the statement said. So the older release's tickets get numbers too. The application's role cannot write the number.

**Tickets that exist are numbered by creation time, then ID,** so the order is always the same. Tickets that an older release made from one plan in the same millisecond may not follow the plan's order. From now on an approval numbers its tickets in the plan's order, one after another.

**A run's commit and the merge commit begin with the key and the title,** as in `DEMO-12: Add a health endpoint`. The IDs follow as the trailers `Crewboard-Ticket` and `Crewboard-Run`.

**The title in a commit is untrusted text.** One function makes the line for the runner and the worker:

- It is one line of at most 72 characters, key included, cut with an ellipsis.
- Every kind of space becomes a plain one. Control, direction, zero-width and other hidden characters are removed.
- It always starts with the key, and git gets it as the value of `-m`, without a shell. So it is never an option.
- crewboard's trailers are always the last paragraph, the only one git reads trailers from. So the title is never one.

## Locks

| Step                  | Creating a ticket                                  | Approving a plan                                |
| --------------------- | -------------------------------------------------- | ----------------------------------------------- |
| 1. Idempotency key    | Tried, never waited for. A second request gets 409 | The same                                        |
| 2. The project's row  | By the trigger                                     | First of all, before anything is read           |
| 3. The brief          | Not used                                           | Locked                                          |
| 4. The event log head | When `ticket.created` is appended                  | At `plan.approved`, before tickets are inserted |
| 5. Idempotency record | Inserted last, under the key from step 1           | The same                                        |

Everyone who waits for both the project and the event log's head takes the project first. An approval inserts tickets while it holds the head, but it holds the project already, so the trigger waits for nothing. No two transactions can therefore wait for each other.

Creating a ticket also waits for an import that holds the project. An import holds it only while it renames or removes files, never during an upload or git's work.

The two migrations are separate files, so that no migration locks `projects` and `tickets` together. The second one locks `tickets` until every ticket has a number.

## Upgrading

Run the migrations first. Then upgrade the server with the web app, the worker and the runners, in any order.

| Together                    | Result                                                                 |
| --------------------------- | ---------------------------------------------------------------------- |
| Older server, new database  | Its tickets get numbers                                                |
| Older runner, new server    | Ignores the key, and writes its old commit subject                     |
| New runner, older server    | Gets no key, and names the stage and the ticket's ID in the subject    |
| A merge by the older worker | Still found, because the second parent and the run trailer identify it |

A write that is repeated within a day of the upgrade can get its stored answer, without a key. The web app reads tickets again.

A later contract migration makes `tickets.number` `NOT NULL`. A check says the same until then.

## Consequences

- Tickets of one project are created one at a time. They already waited for each other at the event log's head.
- A transaction that fails gives its numbers back, so gaps are rare, but nothing may rely on that.
- A ticket's title is now in the project's git history, where it cannot be edited.
- A project's key must stay as it is, or every key of its tickets would change. Nothing can change it today.

## Alternatives considered

- **Numbering in the application.** The older release would create tickets without numbers during an upgrade.
- **A Postgres sequence for each project.** It means creating database objects at run time, and numbers would not follow the plan's order for certain.
- **A table of counters.** Creating a ticket would lock the counter and then the project, through the foreign key. An approval does it the other way round, and the two could deadlock.
- **Storing the whole key.** It repeats the project's key in every row.
- **The highest number plus one, without a counter.** Two transactions would read the same number, and one of them would fail.
