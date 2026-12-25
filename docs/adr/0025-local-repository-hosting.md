# 25. Hosting target repositories locally

- Status: Accepted
- Date: 2026-12-14
- Amended by: [ADR 0028](0028-runners-fetch-repositories-as-bundles.md), runners fetch repositories as bundles through the API and never mount the volume
- Amended by: [ADR 0029](0029-runs-push-their-branch-as-a-bundle.md), the server also writes the volume, but only runs' branches
- Amended by: [ADR 0035](0035-merging-approved-work.md), the worker merges approved work into `main`
- Amended by: [ADR 0051](0051-importing-a-repository.md), a repository can be imported, git runs in a process group instead of through `execFile`, and old scratch folders are removed

## Context

Agents' work lands in a git repository. In phase 1 crewboard hosts every target repository itself, so nothing needs a GitHub account, an OAuth application or a token. A project gets its repository when it is created, either empty or from a seed: a small starter project shipped with crewboard. The worker runs the pipelines (ADR 0004), and runners will clone the repositories to work on them.

Repository files and seeds are untrusted input (engineering standards, Security), and git is a program with configuration files, hooks, credential helpers and environment variables of its own. Every write to the repository can be retried, by Temporal or by a redelivered outbox event (ADR 0021), so creating one has to be idempotent.

## Decision

- **One bare repository per project, on disk.** Each lives at `<CREWBOARD_REPOS_DIR>/<org_id>/<project_id>.git`. `CREWBOARD_REPOS_DIR` is required and absolute; Compose mounts the named volume `repositories` there, at `/var/lib/crewboard/repos`.
- **Paths come only from parsed IDs.** A repository's path is built from the project's `OrgId` and `ProjectId`, which are parsed UUIDs, never from a name, key or anything a person typed. It is also resolved and checked to stay inside `CREWBOARD_REPOS_DIR`, and a seed's folder to stay inside the seeds folder, so a bug elsewhere cannot point git outside them.
- **The volume is shared.** The worker creates repositories in it. Runners will mount the same volume to clone from, until the replacement below. The image creates the folder owned by `node`, the user the worker runs as, and Docker gives an empty named volume that ownership. At startup the worker writes and removes a file there and runs `git --version`; if either fails, it logs at `fatal` and exits, so the stack's health check shows the problem rather than every project failing later.
- **git runs only through `execFile`.** One module, `apps/worker/src/repositories/git.ts`, starts git, always with an argument array, never through a shell. ESLint refuses `node:child_process` everywhere else in the apps' and packages' source. Each command stops at the caller's signal or after `CREWBOARD_GIT_TIMEOUT_MS` (30 seconds by default).
- **A minimal environment.** git never sees the worker's environment, only `PATH` (and `SystemRoot` on Windows) plus fixed values: `LC_ALL=C`, no system or global configuration (`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL=/dev/null`), no terminal prompts, and `core.hooksPath=/dev/null`, so no hook ever runs. Repositories are created with an empty template, so they hold no sample hooks either.
- **A fake identity.** Every commit crewboard makes is authored and committed by `crewboard <crewboard@crewboard.invalid>`. The `.invalid` top-level domain is reserved and can never receive mail.
- **Deterministic, create-only `main`.** The first commit's tree is the seed's files, or git's empty tree, written through an index of its own; its message is fixed; its author and committer dates are the project's creation time. So every attempt for a project makes the same commit ID. A repository is initialized in a scratch folder under `CREWBOARD_REPOS_DIR/.tmp` and renamed into place, because two `git init` runs on one path collide on git's config lock; the rename is atomic, so a repository is whole or absent. `main` is then created with `git update-ref refs/heads/main <commit> <zero ID>`, which creates it only if it does not exist yet. A `main` that already holds the commit, with or without later work on top, counts as done.
- **Starting points.** `POST /v1/orgs/{org_id}/projects` takes an optional `seed`; without one, the repository starts empty. The project row records the seed, and `project.created` stays at version 1: the worker reads the seed from the row. Seeds ship in the worker image under `apps/worker/seeds/<name>/`, and the domain's list of seed names must match those folders exactly, which a test checks. A seed is never removed, because projects record its name. The first seed, `node-starter`, has no dependencies, and its tests run with `node --test`, without an install or network access.
- **Ready repositories are recorded once.** When the repository exists, the worker records `repository.ready` with its first commit, through `recordRepositoryReady`, which appends the event only the first time.
- **One workflow per project, started from the outbox.** The outbox consumer `repository-provisioner` (ADR 0021) handles `project.created`: it reads the project's seed and starts the `provisionRepository` workflow with the ID `repository-<project_id>`. The workflow creates the repository, then records it, each as an activity. A redelivery while the workflow runs joins it (`workflowIdConflictPolicy: USE_EXISTING`). One after it has closed is refused (`workflowIdReusePolicy: REJECT_DUPLICATE`), and the consumer counts the refusal as done, so a workflow that failed is never started again by itself.

## Failure modes

- **A conflicted repository.** If `main` exists without crewboard's first commit, something other than crewboard wrote it, and retrying cannot fix that. Creating the repository returns `RepositoryConflict`, which the worker hands to Temporal as a non-retryable failure, so the repository's workflow fails once instead of retrying. Operators alert on failed repository workflows, which the Temporal UI lists, and repair or remove the repository by hand.
- **Faults worth retrying,** such as a git command that times out, a full disk, a git error or Postgres being away, are thrown and retried by Temporal for up to an hour per activity (`scheduleToCloseTimeout`), backing off from one second to at most a minute between attempts, with no limit on their number. An outage shorter than that delays the repository without losing it. A retry repeats nothing harmful, because every step is idempotent. Invalid input, such as an ID or seed that does not parse, fails at once like a conflict.
- **Recovering a failed provisioning.** Because the workflow ID is refused once used, starting a new workflow for the project does not work. Once the cause is fixed (the repository repaired or removed, the outage over), an operator resets the failed workflow from the Temporal UI, or with `temporal workflow reset --workflow-id repository-<project_id> --type FirstWorkflowTask --reason "<what was fixed>"`. The reset run starts over with the same input; each step is idempotent, so it ends with the one first commit on `main` and one `repository.ready`.
- **An unusable folder or a missing git** stops the worker at startup, logged at `fatal` as `cannot write to the repositories folder, CREWBOARD_REPOS_DIR` or `git does not run`. The stack's health check then reports the worker unhealthy. CI also checks that the volume belongs to `node` and is writable.
- **Leftover scratch folders.** A worker that dies during `git init` leaves a folder under `.tmp`. It holds no project data, and a later attempt makes a new one. Removing old ones is a follow-up.

## Consequences

- Nothing outside crewboard is needed to create, hold or clone a repository, and no credential exists to leak.
- A project's first commit is the same on every attempt and on every machine, so retries, redeliveries and two attempts at once all end with one commit on `main`.
- **The shared volume is the weak point.** It holds every organization's repositories, and anything that mounts it can read and write all of them. That runs against architecture rule 8, under which runners reach only the API. It is acceptable only while runners are trusted local processes of the same install, as in phase 1.
- Backups must include the `repositories` volume as well as Postgres.
- git becomes part of the worker image. Its Debian version is not pinned, because Debian replaces old versions in its archive with security fixes; the base image is pinned by digest.

## Replacing the shared volume

ADR 0028 replaces this plan: runners fetch a job's repository as a git bundle through the API, and only the worker and the server mount the volume. Since ADR 0029 the server mounts it read and write, and pushes each run's branch into it through one function that writes only `refs/heads/crewboard/`; the worker stays the only writer of `main`.

A later phase serves the repositories over git's smart HTTP protocol, through `git http-backend` behind the crewboard server, at a path that names the organization and project. Each request is authorized by the run's capability token (ADR 0011), which names one project, so a runner can clone and push only the repository of the ticket it works on, and only while its lease holds (ADR 0008). Runners then clone over the API like any other client, stop mounting the volume, and only the server and the worker keep it. The layout on disk and the way repositories are created stay as they are.

## Alternatives considered

- **GitHub, GitLab or a Gitea server.** Needs accounts, applications and tokens, which phase 1 rules out, or another service to run.
- **A git library such as isomorphic-git or libgit2 bindings.** No external program, but a new dependency, and a second implementation of git to trust beside the one runners use.
- **git over SSH.** Needs keys to issue, rotate and revoke per runner, where HTTP reuses the capability tokens.
- **Running git through a shell, or with the worker's environment.** Simpler to write, but a shell parses its arguments, and the host's configuration, hooks and identity would shape what crewboard commits.
- **`git init` straight into the final path.** Two attempts at once fail on git's config lock, and a crash can leave a half-initialized repository there.
- **Recording the seed in a version 2 of `project.created`.** Puts the starting point in the audit log, at the cost of a new event version and an upcaster. The project row already records it.
