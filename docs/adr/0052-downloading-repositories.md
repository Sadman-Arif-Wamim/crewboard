# 52. Downloading repositories as git bundles

- Status: Accepted
- Date: 2026-12-25
- Amends: [ADR 0028](0028-runners-fetch-repositories-as-bundles.md), [ADR 0029](0029-runs-push-their-branch-as-a-bundle.md), [ADR 0036](0036-human-review-gate.md)

## Context

The work crewboard does has to come out again. Its repositories are on a volume that only the server and the worker mount. Building a bundle runs git on the server, which has a cap on that, and runners need the same cap for their jobs.

## Decision

**Members download a git bundle,** of a project's `main` at `GET /v1/orgs/{org_id}/projects/{project_id}/bundle`, or of one run's branch at `GET /v1/orgs/{org_id}/runs/{run_id}/bundle`. The project page and the run page link to them.

**A bundle holds one branch and a `HEAD` on it,** so `git clone` checks its files out. The project's own `HEAD` is `main`. For a run, the server makes a temporary repository whose `HEAD` is the run's branch and which borrows the project's objects, so nothing is copied.

**Runners go first.** Downloads use the git slots of ADR 0028, `CREWBOARD_BUNDLE_MAX_CONCURRENT_BUILDS`:

- With two slots or more, downloads leave one free.
- When a runner finds no free slot, it takes a download's. The download's git is stopped, the runner starts, and the download starts over when a slot is free.
- With one slot, a download may use it, and gives it up the same way. So downloads still work, and a runner waits only for git to stop.
- A download waits at most 20 seconds for a slot each time, and starts over at most three times. Then it answers `503 ExportBusy` with `Retry-After`.

A runner gets `503 BundleBuildsBusy` only when other runners' work, or diffs, hold every slot.

**Building a file may take longer than a request.** Requests end after `CREWBOARD_REQUEST_TIMEOUT_MS`, 10 seconds. That also ended the build of a runner's bundle, whose own timeout is 60 seconds, so a large project's jobs could never start. Downloads and runners' fetches now have only the build's timeout, and an upload only its limit on silence.

**At most four downloads are built or on their way at once,** since each is a file on the server's disk. A client that reads nothing for a minute is cut off.

## Consequences

- When runners are busy all the time, a download of a large project may never finish building. The person sees a failed download and can try again.
- Work a runner displaced is done twice.
- A browser shows a refused download only as failed, without the reason. The API gives it.
- A run that changed nothing answers `404 RunHasNoWork`. The run page offers a download once a job has succeeded, and cannot tell whether it changed anything.

## Alternatives

- **A separate cap for downloads.** Both caps together would allow more git than the operator chose.
- **Making downloads wait without giving up slots.** With one slot, a large download would hold up every runner for a minute.
- **An archive of the files.** It has no history, and could not be pushed anywhere.
- **git over HTTP.** It would need credentials for git clients, which nothing needs yet.
