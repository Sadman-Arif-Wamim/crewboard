# 56. Finding files in a large project with a small model

- Status: Accepted
- Date: 2026-12-28
- Amends: [ADR 0047](0047-reference-agent-and-plain-settings.md), [ADR 0048](0048-planner-and-qa-with-small-models.md)

## Context

The reference agent shows its model at most 400 file names, those nearest the top. In a larger project the file to change is often not among them, and then no reply can name it. The agent also refused to write such a file, since something it had not listed was there already.

QA had the same gap: it showed only changed files that were among those names. If none was, the job failed, whatever the work was like.

Since [ADR 0055](0055-telling-agents-about-a-project.md) the board can tell an agent the project's folders.

## Decision

**Folders first, then files.** When its list is cut, the agent calls `get_project_summary` and asks its model one more question: in which folders to look, at most 8. Then it lists the files below those folders, and asks which to read, as before. A project whose files all fit in the list is asked nothing new, and the board is not called.

**The question shows the folders and nothing else of the summary.** They take at most 8 KiB, and less when the model's context has less room beside the ticket: then the deepest are left out first. If not even one fits, the question is not asked. The README and the rest would take the room without helping to choose.

**The disk decides, not the summary.** The summary may describe another commit than the run's.

- A folder that is not in the workspace is not offered. Each part of its path is looked at without following a link.
- A folder at the top that the summary lacks is offered too, at most 50 of them.
- Picked folders are checked again when they are listed. One that is gone by then is left out.

**Only the picked folders are read for the second list,** and the top without its subfolders. So what else the project holds does not count, however much it is. The list keeps to the same 400 names and 12 KiB, or less in a small context. Files at the top get up to half of it. The folders share the rest equally, and what one does not need goes to the others. When something is left out, the model is told that the list is not whole.

**Without help, it works as before.** The agent goes on with the files nearest the top when:

- the contract is older than the tool, or the board has no summary or cannot be reached
- the model picks no folder, or gives no usable reply in 3 tries
- the picked folders hold no file that can be listed

**What may be read this way may be changed.** Files of the second list count as listed, for reading and for writing. The runner still checks every path ([ADR 0044](0044-role-contracts-and-agent-conformance.md)).

**QA is shown changed files whether or not they were listed.** The runner names them, and the names are untrusted. One counts when its path keeps the rules for writing and leads to a regular file in the workspace with no link on the way. It can then be corrected too. QA reads at most as many as half of the run's steps, 80 by default, so that enough are left for its check and corrections. As before, it reports how many of the changed files the model was shown.

**Names with hidden characters are not listed,** by the rule that ADR 0055 has for folders.

## Consequences

- A run in a large project asks one question more, or up to three with retries. A run may still ask 40 in all, and the most that any role needs is 33.
- A picked folder with thousands of files is still cut, nearest its top first. The question asks for small folders, and nothing makes the model pick them.
- A new folder deeper down is not offered by its own name, only as part of the folder above it.
- After picking folders, the model no longer sees names from the first list, except those at the top.
- The board connection is tried again after a failure. One that failed for the summary would otherwise have cost a planner its plan.
- The replies in the recordings are hand-written. They show that each role reaches a file beyond the first 400 names, not that a model picks the right folder.

## Alternatives

- **A longer list.** A small model's context has no room for it.
- **Going down one level at a time.** Each level would cost a question, and a wrong turn could not be undone.
- **Choosing folders by words of the ticket, in code.** It costs no question, but fails when the ticket uses other words than the project.
- **Failing the run when the model picks no usable folder.** The question is there to help, and the usual list may be enough.
