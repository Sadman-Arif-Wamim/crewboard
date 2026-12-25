# 28. Runners fetch repositories as bundles through the API

- Status: Accepted
- Date: 2026-12-16
- Amended by: [ADR 0029](0029-runs-push-their-branch-as-a-bundle.md), runs push their branch as a bundle, and the server mounts the repositories read and write; [ADR 0033](0033-ticket-pipeline-workflow.md), a bundle can hold an earlier run's branch
- Amended by: [ADR 0052](0052-downloading-repositories.md), people's downloads share the cap, runners go first, and a build may outlast the request timeout

## Context

A runner works each stage job in a git checkout of the job's project (ADR 0027). The repositories live in the worker's `repositories` volume (ADR 0025), and ADR 0025 had runners mount that volume until git over smart HTTP replaced it. Mounting it gives a runner every organization's repositories to read and write, which architecture rule 8 forbids: runners reach only the API. Runners now claim real jobs, so they need the repository of the job they hold, and nothing more.

This decision covers how a runner fetches a repository. ADR 0029 covers how it sends back a run's branch.

## Decision

**A job starts from a base commit.** `stage_jobs.base_commit` is set when the job is created: the commit on the project's `main` the run starts from. The claim response carries it as `job.base_commit`.

**The server hands out a git bundle of the job's repository.** `GET /v1/orgs/{org_id}/stage-jobs/{job_id}/repository` answers `200` with `application/x-git-bundle`: a bundle of the project's `main`, as `git bundle create` writes it, which holds the base commit. The request carries the runner's credential and the lease's token in the `Crewboard-Fencing-Token` header, and the server checks the lease as for any write (ADR 0008): `409 StaleLease` or `LeaseExpired` for a lease that is not the caller's, `404` for an unknown job. A base commit that is not on `main` gets `409 BaseCommitUnavailable`, and the job can never start.

**Every route under a job's path is fenced, reads included.** The server refuses at startup any route under `/stage-jobs/{job_id}/` that is not registered as fenced, and the contract test calls every such read with a stale token.

**Building a bundle is capped.** It runs git on the server for every fetch, so a server builds at most `CREWBOARD_BUNDLE_MAX_CONCURRENT_BUILDS` bundles at once, 2 by default. Beyond that it answers `503 BundleBuildsBusy` with `Retry-After`. Each build is stopped after `CREWBOARD_BUNDLE_BUILD_TIMEOUT_MS`, 60 seconds by default, and answers `503 BundleBuildTimedOut`. The SDK retries both, waiting as long as `Retry-After` says. A bundle is written in a folder of the server's own temporary folder and deleted on every path: after it is sent, when the build fails or times out, and when the client disconnects partway.

**The server reads the repositories.** The Compose stack mounts the `repositories` volume on the server, set by `CREWBOARD_REPOS_DIR`. At startup the server checks that it can use the folder and that git runs; if not, it logs at `fatal` and exits. Runners never mount it. This decision mounted it read-only; ADR 0029 makes it read and write, so the server can write runs' branches, and only those.

**git runs through one package.** `packages/git` runs git through `execFile` with an argument array and a minimal environment (ADR 0025), for the worker, the server and the runner alike. Nothing else in the codebase starts a program, except the runner's agent and test command (ADR 0029).

**The runner keeps a cache and a worktree per job.** For each claimed job, the runner:

1. downloads the bundle into its data folder, refusing one larger than `CREWBOARD_RUNNER_MAX_BUNDLE_BYTES`, 1 GiB by default;
2. fetches it into a bare cache repository for the project, `<data dir>/repositories/<org>/<project>.git`, which it creates on first use in a scratch folder and renames into place;
3. adds a worktree at the base commit, `<data dir>/workspaces/<job>`, on the run's branch, `crewboard/<ticket>/<run>`.

Paths and branch names are built only from parsed IDs and the parsed base commit, so nothing a ticket says reaches git. When the job ends, however it ends, the runner removes the worktree, its branch and the download. At startup it removes every workspace and download a previous run left, and every run branch, which only a workspace uses.

## Failure modes

- **The server is busy building bundles.** The runner's fetch is retried after `Retry-After`; if it still fails, the runner releases the job with `runner_error` and another attempt claims it.
- **The lease is lost during the download.** The fetch answers `409` and the runner stops the job. A download already under way finishes, but the runner's next renewal is refused and nothing it does afterwards is accepted.
- **The runner crashes mid-job.** The workspace and its branch stay on disk until the next start, which sweeps them. The cache stays, so the next fetch of the project updates it.
- **The repository outgrows the cap.** The job fails with a log line naming `CREWBOARD_RUNNER_MAX_BUNDLE_BYTES`.

## Consequences

- Runners hold only the repositories of jobs they have worked, and fetch one only while they hold a lease on a job of that project. ADR 0025's shared volume is no longer a runner's concern.
- Every fetch sends the whole of `main`. Repositories in phase 1 are small seeds, so this is cheap; a project that grows large needs incremental fetches, which a bundle can carry later (`git bundle create` with the runner's last known commit as a prerequisite).
- The server needs git in its image, and a mount of the volume, which only works while the server and the worker share a host. A server on another host needs the repositories served to it, which is a later decision.

## Alternatives considered

- **git over smart HTTP, through `git http-backend` behind the server** (ADR 0025's plan). It gives clone, fetch and push with git's own protocol, but it starts a CGI program per request inside the server, git's protocol negotiation would need the fencing check wired into every request, and pushing would let a runner write `main` unless every ref update were checked. A bundle is one file the server builds and checks itself, and the server's own routes keep authorization in one place.
- **Runners keep mounting the volume.** No new code, but it breaks rule 8 and gives every runner every organization's repositories.
- **An archive of the base commit's tree, such as a tarball.** Simpler to unpack, but it has no history, so the agent cannot see what changed, and the run's branch could not be sent back as commits on top of the base.
