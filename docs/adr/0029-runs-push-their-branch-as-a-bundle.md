# 29. Runs push their branch as a bundle, and the server writes it

- Status: Accepted
- Date: 2026-12-17
- Amended by: [ADR 0043](0043-engines-and-agent-profiles.md), which replaces the two agent settings with engines, [ADR 0044](0044-role-contracts-and-agent-conformance.md), which judges permission requests by the role's contract, and [ADR 0045](0045-agent-sandbox.md), which runs agents and tests in a sandbox and refuses new submodules
- Amended by: [ADR 0049](0049-run-limits-and-usage.md), the agent’s turn is limited by its role too, and a turn that runs out fails as `time_limit_reached`
- Amended by: [ADR 0052](0052-downloading-repositories.md), an import can take the git slot of a download

## Context

A runner now runs an agent in a job's workspace (ADR 0028), commits what the agent changed and must hand the result back. ADR 0028 left that half open. Three rules constrain it:

- Runners reach only the API (architecture rule 8), so a runner cannot write the `repositories` volume.
- The worker was the volume's only writer (ADR 0025), and the server mounted it read-only (ADR 0028).
- A branch arrives from a machine crewboard does not control, perhaps someone's own computer, so nothing about it can be trusted: which refs it carries, what it builds on, who it says committed it.

The same work also decides how the runner starts the agent and the test command, and what it may let the agent do.

## Decision

**A runner pushes its run's branch as a bundle.** `PUT /v1/orgs/{org_id}/stage-jobs/{job_id}/branch` takes `application/x-git-bundle`, with the runner's credential, the lease's token in the `Crewboard-Fencing-Token` header, and an `Idempotency-Key`.

- The server streams the body into its own temporary folder, at most `CREWBOARD_RUN_BRANCH_MAX_BYTES` (64 MiB by default; larger gets `413 RunBranchTooLarge`). The file is removed once the response is sent or the client goes away.
- The body's SHA-256 and size stand for it in the request's fingerprint, so a retry of the same file under the same key replays, and a different file under that key gets `422 IdempotencyKeyReused`.
- A push may replace the branch: the job's completion names the commit that counts.

**The server checks the bundle before anything is written**, and answers `422 RunBranchRefused` with the reason when a check fails:

- The bundle carries exactly one ref, `refs/heads/crewboard/<ticket_id>/<run_id>` of the job, never `main` or any other.
- Its only prerequisite is the job's base commit.
- It is fetched into a scratch repository that borrows the project's objects (alternates), with `fetch.fsckObjects` and no tags.
- The tip descends from the base commit, adds at most 1,000 commits, and none of them is a merge.
- Every commit's author and committer is crewboard's own identity.

The import runs while the job's row is locked and its lease checked (ADR 0008), so a runner whose lease was taken over can never write the branch after the new holder has. Imports share the bundle builds' cap on concurrent git work and their timeout; a busy or slow server answers `503` with `Retry-After`, and the write rolls back, so the retry runs again.

**`writeRunBranch` is the server's only write to a repository.** Every server-side git write goes through this one function in `apps/server/src/repositories/run-branches.ts`. It refuses, before git runs, any ref outside `refs/heads/crewboard/` or with a segment git could reinterpret, `refs/heads/main` included, and a test holds it to that. The server never writes `main`, tags or configuration.

**The server mounts the repositories read and write.** This amends ADR 0025 and ADR 0028: the worker still creates repositories and their `main`, and the server writes only run branches. At startup the server checks that it can read and write the folder.

**A job completes with what its run produced.** `POST …/complete` requires a result:

- A succeeded run names its change (the commit and its diff statistics) and its test, `passed` or `not_configured`.
- A failed run names a reason, a message, and its change and test when it got that far.
- An empty change fails as `empty_change`, and a failed test as `tests_failed`, never as succeeded.
- A result with a change is accepted only once the run's branch points at that commit (`409 RunBranchMissing` otherwise).
- `stage_job.completed` stays at version 1; the result is stored on the job.

**Progress is stored beside the job, not in the event log.** The runner coalesces the agent's session: runs of message chunks and of thought chunks, a tool call with its updates, and the latest plan each become one entry; other updates are dropped. It flushes every 2 seconds, when 32 KiB is waiting, and at the end.

- `POST …/progress` stores entries in `stage_job_progress`, numbered under the job's lock.
- A batch holds at most 100 entries and 64 KiB, and an entry at most 8 KiB of text.
- A job holds at most 2,000 entries and 2 MiB. Beyond that the server answers `409 ProgressLimitReached`, and the runner stops sending.

**The runner reads the ticket through a fenced read.** `GET …/ticket` answers the title, description and lane. The prompt is fixed instructions followed by the ticket in a block of its own; the ticket's text never reaches a command line.

**The runner's `programs.ts` is the second place that starts programs**, after `packages/git`. It starts the agent and the test command:

- From an argument array, without a shell, in the workspace.
- With an allowlisted environment: `PATH`, `HOME`, `USERPROFILE`, `SystemRoot`, the temp variables and `LANG`. The agent also gets the names in `CREWBOARD_RUNNER_AGENT_PASS_ENV`. No `CREWBOARD_` variable is ever passed, so the runner's credential never is.
- Stopping sends `SIGTERM` to the program's process group, then `SIGKILL` after 5 seconds. On Windows only the program itself can be stopped, and a command must name an executable, not a `.cmd`.

ESLint refuses `child_process` everywhere else.

**Every step of a run has a timeout:**

- `initialize` and `session/new` each get `CREWBOARD_RUNNER_AGENT_START_TIMEOUT_MS`.
- The turn gets the stage's `timeout_minutes`; when it runs out, the runner sends `session/cancel`, waits 5 seconds, then stops the agent, and the job fails as `agent_timed_out`.
- The test command gets `CREWBOARD_RUNNER_TEST_TIMEOUT_MS`, and its output is kept as its last 16 KiB, without control characters.

**The agent works only inside the workspace.** The runner offers it `fs/read_text_file` and `fs/write_text_file` and no terminal.

- Each path is resolved to its real path, so a symlink cannot lead out, and nothing under `.git` is touched.
- A write goes to a temporary file in the real folder, then is renamed into place.
- A permission request is allowed only when it names at least one location and every one is inside the workspace; anything else is denied.

**Commits use crewboard's identity only.** `packages/git` runs with no global or system configuration, and command-line settings turn off hooks, commit and tag signing and file system monitors. They outrank even a repository's own configuration. The runner commits through the worktree's git folder, recorded before the agent ran, so a rewritten `.git` file changes nothing.

**A runner without a configured agent runs the built-in simulated agent.** When `CREWBOARD_RUNNER_AGENT_COMMAND` is unset, the runner runs `@crewboard/sim` over stdio and logs a warning at startup, so a misconfigured runner is obvious.

## Failure modes

- **The lease is lost mid-run.** Progress, the push and the completion get `409`; the runner stops and the next holder starts over. A branch the old holder pushed is replaced by the new holder's push.
- **The server is busy or slow importing.** `503` with `Retry-After`; the SDK retries, and if that fails the runner releases the job with `runner_error`.
- **The bundle breaks a rule.** `422 RunBranchRefused`. The runner made it itself, so this is a runner bug, and the job is released with `runner_error`.
- **The agent hangs, exits or refuses.** The job fails as `agent_timed_out` or `agent_failed`, with a message saying which.
- **The server dies mid-import.** The fetch writes the ref last, after its objects; a scratch repository left in the temporary folder holds nothing the project needs, and the folder is the server's own.

## Consequences

- Runners still reach only the API, and only the branch of a job they hold can be written: never `main`, never another run's branch.
- The server can now write the volume, so a server bug could write a repository. One guarded function is the only write path, which keeps that reviewable.
- **Tests run on the runner's machine, as the runner's user, without container isolation, until phase 2.** So does the agent, which could read anything that user can, the runner's data folder included. The workspace checks keep an honest agent inside its workspace; they are not a sandbox, and a check-then-use race remains.
- The server and the worker must still share a host for the volume.

## Alternatives considered

- **The worker imports the bundle in an activity.** Keeps the worker the only writer, but the upload must wait somewhere both can reach until the activity runs, and the runner learns whether its branch was accepted only after the workflow has moved on.
- **git's smart HTTP `receive-pack` behind the server, with checks in a pre-receive hook.** git's own protocol, but a CGI program per push, and the fencing check and every ref rule would live in a hook outside the server's own code.
- **Patches, such as `git format-patch`, applied on the server.** Rebuilds the commits instead of checking them, loses binary files without extra care, and needs a work tree on the server.
- **Letting runners mount the volume.** No new code, but it breaks rule 8 and lets any runner write every organization's repositories.
