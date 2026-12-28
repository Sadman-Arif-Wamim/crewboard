# 48. Planning and checking with a small model, and a local Ollama

- Status: Accepted
- Date: 2026-12-23
- Amends: [ADR 0033](0033-ticket-pipeline-workflow.md), [ADR 0040](0040-telling-agents-their-stage-and-attempt.md), [ADR 0047](0047-reference-agent-and-plain-settings.md)
- Amended by: [ADR 0050](0050-waiting-clocks-and-a-second-test-run.md), tests that fail after a check that changed nothing run once more
- Amended by: [ADR 0056](0056-finding-files-in-a-large-project.md), QA is shown changed files that it did not list itself

## Context

The reference agent only built. A person without an account at a vendor of agents still had simulated agents plan and check, and had to bring an Ollama of their own.

Planning and checking are harder to get right than building. A plan has rules between its tickets, which a small model breaks easily. A check asks a model for a judgement, and a small one says "looks good" to almost anything.

## Decision

**The planner's reply is checked in code before the board sees it.** The model chooses files to read, then replies with tickets. The agent checks them with the board's own code from `@crewboard/domain`: the lanes, the keys, blockers that are not in the plan, cycles and the sizes. It allows 12 tickets, fewer than the board does. All the problems go back to the model at once, and it gets 3 tries. Only then does the agent call `propose_plan`. If the board still finds problems, they go back the same way. A refusal for any other reason ends the run, since no other plan would change it. Nothing the model adds beside a ticket's own fields is passed on. A planner may run for 25 minutes, less than the runner's 30, so that it ends with a reason of its own.

**QA looks at the changed files, and either corrects them or says it found nothing.** The model replies with a verdict, a summary and corrections. A verdict that does not match its corrections is asked for again. Corrections are written as a builder's steps are, with the same checks on every path. The agent never says that the work is approved or correct. It posts how many of the changed files the model was shown and, when it found nothing, that this is no proof that nothing is wrong. When it can show none of them, the job fails, as passing would look like a check.

**The runner names the changed files.** `session/new` holds `crewboard/changed_files` in its `_meta` for a QA job, beside the stage and the attempt: `names`, at most 200 or 8 KiB of them, and `total`. Every engine that does QA gets them. They are names from the repository, so an agent must treat them as untrusted; the reference agent reads only those it also lists itself. An agent cannot run git in the sandbox to find them out, and may ignore them.

**The default pipeline runs the tests after QA too.** QA may change files, and nothing tested those changes before a person saw them. When the tests fail, the ticket goes back to the build with their output. If QA had corrected the work, the next build is told so, because the corrections themselves are not kept.

**An Ollama in the Compose stack, with a profile of its own.** Without `--profile ollama` nothing of it is started or downloaded. It publishes no port, not even on `127.0.0.1`: Ollama asks for no password, and any page or program on the machine could use a port. The runner reaches it on the stack's network, the sandbox only through the runner's gateway, and models are pulled with `docker compose exec`. `OLLAMA_NO_CLOUD` turns off the models that Ollama runs on its own servers, so that a wrong name fails instead of sending code away or costing money. An Ollama installed on Windows works too; there the person turns its cloud off. The steps are in [Use a local model](../local-models.md).

**A recorder for real runs.** It stands between the agent and Ollama, passes both sides on, and writes them to a file that the fake model can play, with the model, its digest, the server's version and the date. It keeps no headers, and never overwrites a file. It and the smoke test run only when asked for, and nothing in CI waits for either.

## What a QA run with a small model proves

Very little on its own, and crewboard does not let it count for more.

| What                             | Who decides it                     | What it shows                                                                                           |
| -------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------- |
| The tests pass                   | The runner, which runs them itself | The work does what its tests check. The builder may have written them                                   |
| QA found nothing                 | The model                          | The model was shown the files and named no problem. It may have missed one, or been misled by the files |
| QA corrected something           | The model, then the runner's tests | The corrected work passes the tests, not that it was wrong before                                       |
| The change is what was asked for | A person, at the review            | This is the only approval there is                                                                      |

The model that checks is usually the one that built, so it tends to share the same mistakes. QA's success moves a ticket to review and never past it: a merge needs a person ([ADR 0036](0036-human-review-gate.md)). The value of the stage is in the problems it does find before a person spends time.

## What the tests show, and what they do not

One recording takes a brief through planning, a build and a check that corrects it, first in a runner and then in the whole Compose stack, up to the merge. Others hold plans that break each rule, work that is wrong though the model finds nothing, a correction that breaks the tests, and hostile repositories that mislead the planner and QA. **Every reply was written by hand.** They show what the agent does with a reply. They say nothing about how well a model plans or checks, and no real model has been tried yet.

## Consequences

- The agent depends on `@crewboard/domain`, so that package is in the sandbox's image. It holds rules and no secrets.
- A project's tests run once more for every ticket that uses the default pipeline. A pipeline file of a project's own is not changed.
- The model sees whole files as they are now, not what changed in them, and no file over 16 KiB. It cannot see that a file was deleted.
- Work whose files are all too large or not text fails its QA stage, and the ticket is blocked. Someone then has to check it, or choose another engine for QA.
- An Ollama in Compose runs on the processor alone. One on Windows can use the graphics card.
- A recording is replayed in one order, so only runs with one ticket at a time are worth recording.

## Alternatives

- **Repairing a bad plan in code,** by dropping an unknown blocker or breaking a cycle. The order of the tickets would then be the code's guess, and the person approving the plan would not know.
- **Letting the board alone check the plan.** It does check it again. But then every bad try would be a refused call to the board, and the agent's own limits would be found out late.
- **A verdict that sends the ticket back to the build.** A small model that finds problems that are not there would keep a good change going round. A correction has to pass the tests and be read by a person.
- **Having the model guess which files changed.** It would read other files and call that a check.
- **Publishing Ollama's port on `127.0.0.1`.** Nothing needs it.
