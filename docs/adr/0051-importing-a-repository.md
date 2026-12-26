# 51. Importing a repository from a git bundle

- Status: Accepted
- Date: 2026-12-25
- Amends: [ADR 0025](0025-local-repository-hosting.md)
- Amended by: [ADR 0053](0053-importing-from-a-url.md)

## Context

A project could start only empty or from a seed. People want crewboard to work on code they already have. Such a repository is untrusted: a few hundred bytes can unpack to gigabytes, and a file name or a `.gitmodules` can be made to attack whoever checks it out.

## Decision

**A person creates the project with `import: true`, then uploads a git bundle** to `POST /v1/orgs/{org_id}/projects/{project_id}/imports/bundle`. The server streams it to the repositories volume, never into memory, and answers `202`. A workflow, `importRepository`, does the rest, and the project page shows how far it is.

**Only the default branch comes in, as `main`, with its whole history.** That is the branch the bundle's `HEAD` is on. Without a `HEAD`, it is the bundle's only branch; with several branches the import is refused, and says how to make a bundle that names one. Other branches, tags and anything under `refs/heads/crewboard/` are left out.

**The bundle is checked in steps, each before the next one can be made expensive.**

1. The server reads only the header, at most 8 MiB. It refuses what is no bundle, one that needs commits it does not hold, and SHA-256 repositories.
2. The worker fetches the bundle into a scratch repository. That unpacks no file.
3. It reads the listing of `main` as a stream and stops at the first limit reached: 250,000 files, 250,000 folders, or 2 GiB of files. A bundle of 764 bytes can list ten million files, and one of folders alone can hold no file at all, so folders count too.
4. It fetches only `main` into a second, clean repository, in which git checks every object. Fetching from a bundle stores the objects of all its branches, so the first repository is never kept. This is also why the checks are here: git before 2.46 does not check what it fetches from a bundle, and versions before 2.48 ignore the settings below when they do.
5. The clean repository is moved into place while the import's row is locked, together with `repository.ready`. It is there whole or not at all.

**git's memory is limited too.** git rebuilds each packed file in memory before anything can look at its size: a bundle of 16 KB made it use 3 GB. So no git command may ask for more than 640 MiB at once (`GIT_ALLOC_LIMIT`), and an import that needs more is refused as damaged or unsafe. An import also uses one thread, and does not look for new ways to compress files, which would load several at once. Honest repositories stay below: git itself never stores a file of over 512 MiB in the form that needs this memory. The variable is not in git's documentation, so a test checks that it works.

**Objects are checked with `fetch.fsckObjects`, and three checks only warn.** Old tools made these mistakes in repositories that people still use:

| Check                    | What it finds                                         | Why it is harmless                                                |
| ------------------------ | ----------------------------------------------------- | ----------------------------------------------------------------- |
| `zeroPaddedFilemode`     | A file mode in a folder's listing written as `040000` | git reads the same mode with or without the zero                  |
| `badTimezone`            | A time zone in a commit that no place has             | It is only shown to people; the time itself does not depend on it |
| `missingSpaceBeforeDate` | No space between an author's address and the date     | It affects only how the author and date of that commit are shown  |

None of the three is about a path, a `.git` name, a symlink or `.gitmodules`. Those checks protect whoever checks the files out, and stay strict.

**Submodules and Git LFS files stay as they are.** Nothing is fetched for them, and the project's dependencies are not installed. The page says both. Since [ADR 0054](0054-installing-a-projects-dependencies.md), runners install them.

**Limits.** `CREWBOARD_IMPORT_MAX_BYTES` (512 MiB, at most 768 MiB) limits the upload, and the repository on disk. It is below the 1 GiB a runner fetches. `CREWBOARD_IMPORT_TIMEOUT_MS` (10 minutes) limits the worker's preparation. An organization uploads one repository at a time and a server takes two, a project has one import at a time, and a worker prepares two. An upload that sends nothing for a minute is ended.

**A failed import leaves no repository, says why in words, and can be tried again.** Each attempt is a row of `project_imports`, with the events `repository.import_requested` and `repository.import_failed`. Briefs and tickets wait for `repository.ready` as before, so nothing starts on half an import. An attempt still open after two hours has lost its workflow, and a new one replaces it.

**A stopped git command ends its helpers too.** git starts other programs, and ending only git left them running. Every git command now runs in a process group of its own. At a timeout the group is asked to stop, and then killed. Compose runs the server and the worker with `init: true`, so the helpers are also cleaned up.

**Leftovers are removed.** Each hour the worker deletes uploads and scratch folders that belong to no running import and that nobody has touched for two hours. ADR 0025 had left this open.

## Consequences

- An import needs about three times its size on disk for a moment: the upload and two repositories.
- The server now writes to the volume outside runs' branches, but only below `.uploads`.
- git reads untrusted data on the worker. It checks nothing out, runs no hook and reaches no network.
- A repository with an object that git refuses cannot be imported until its history is rewritten.
- Operators alert on two log messages. `repository import failed` with `reason: server_fault` is a fault of the installation; other reasons are about the file. `import sweep failed` means leftovers stay.
- On Windows, where there are no process groups, only git and the helpers Windows can name are ended. Windows is for development only.

## Alternatives

- **Checking the bundle on the server.** The person would hear at once, but the server would spend minutes of CPU on untrusted input beside the API.
- **An archive of files.** Simpler to make, but it loses the history.
- **Refusing every object git complains about.** Many old public repositories have one of the three mistakes above.
- **Keeping the first repository and deleting the other branches in it.** Their objects would stay, and be unchecked.
- **Fetching submodules.** They name addresses of the uploader's choice, which the worker would then open.
