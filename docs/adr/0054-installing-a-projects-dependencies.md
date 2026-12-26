# 54. Installing a project's dependencies

- Status: Accepted
- Date: 2026-12-25
- Amends: [ADR 0045](0045-agent-sandbox.md), [ADR 0050](0050-waiting-clocks-and-a-second-test-run.md), [ADR 0051](0051-importing-a-repository.md)

## Context

Agents and tests run in a sandbox that reaches no package registry, so the tests of an imported project failed for want of its dependencies. Installing them runs code from strangers with a network. That code must not get a key, reach more than it needs, change what is committed, or leave something for the next run.

## Decision

**A stage may name a setup command,** `setup_command` in the pipeline file, a list of arguments like `test_command`. A project without a pipeline file that has a `package-lock.json` gets `npm ci`. Any other project keeps today's behaviour.

**Setup runs before the agent, and anew before the tests.** After the run's commit, the runner empties the workspace, puts back the commit's files and runs setup again. So the tests see the dependencies the commit names, and nothing that the agent left in `node_modules` or in an ignored file. When tests run a second time (ADR 0050), so does setup.

**It is a program in the sandbox with a gateway of its own,** which leads only to the addresses the operator lists in the runner's file:

```json
{ "setup": { "allow_hosts": ["registry.npmjs.org:443"] } }
```

It gets no key, no token and no way to the board's tools. The first setup runs before the runner asks for the run's token. Agents and tests still cannot reach a registry.

**Setup is never skipped.** With no address listed it runs without a way out. A project with nothing to install passes. When it fails, the message says that the runner lists no registries and which setting to change.

**What setup makes stays out of the change,** whatever `.gitignore` says. After setup the runner puts tracked files back and notes every path that is left. A folder with no tracked file in it counts as a whole, so what a tool writes into `node_modules/.vite` later stays out too. The change is then staged by name, with `git update-index` and not `git add`. `git add` takes a file named `:(exclude)new.js` for a pattern and leaves out `new.js` without an error, refuses files whose folder an agent replaced with a link, and took 19 seconds for 30,000 names, against 0.2.

**Its caches are in a folder that only the sandbox has,** `/var/lib/crewboard-setup`, which is its `HOME` and `TMPDIR`. The launcher empties it after each program and when it starts, so no run reads what another left. It is a volume, since `/tmp` is memory.

**A failure says what to do.**

| When setup fails                   | What happens                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| Before the agent                   | No agent starts. The attempt ends with `setup_failed`                                            |
| On the run's commit                | The tests do not run. The attempt ends with `setup_failed_on_change`, and the next agent is told |
| On a commit the run did not change | The attempt ends with `setup_failed`                                                             |

The run page shows how long setup took, the end of its output, and up to 10 addresses the gateway refused, each once. A person cannot see the runner's log, and some packages download files from other hosts. If a change edits a `package.json` and no lockfile, the message says that a person must add the dependency first.

**Setup has 10 minutes each time,** `CREWBOARD_RUNNER_SETUP_TIMEOUT_MS`, at most an hour. It is not part of `timeout_minutes`. The runner says with each claim how long a run may take beside the agent's turn, and the worker's clock waits that long, up to 58 hours.

**The disk is limited by measuring what the job itself wrote.** Docker cannot limit a volume. While a program runs, the launcher runs `du` over the workspace and the setup folder, as the programs' user, and stops the program above 10 GiB (`CREWBOARD_SANDBOX_MAX_DISK_BYTES`). It counts the blocks the files take now, the checkout included, not all that was ever written. It waits 2 seconds between measurements, or four times as long as the last one took, up to 30 seconds. After three failed measurements in a row the program is stopped. The disk's free space says nothing about the job, since other programs write there too. It is only a floor: the launcher looks each second, and stops the program when less than 2 GiB is free.

**An older sandbox image is refused.** The launcher's protocol is now version 2. A runner that finds version 1 claims nothing. Its log and the Agents page say that the image must be rebuilt.

## Upgrading

Each step needs the one before it:

1. The server and the worker, together.
2. Every runner with its sandbox. Rebuild custom sandbox images, and take the new volume and setting from `compose.yaml`.
3. `setup` in the runners' files. An older runner refuses a file that has it.
4. `setup_command` on a project's `main`. An older worker or runner refuses a pipeline that has it.

## What this does not stop

- **A bad package.** It can change what the tests see, and send the project's code to a listed address. It gets no key, and nothing it makes is committed.
- **An agent that hides its files from `du`.** Both run as the same user, so it can close a folder, or delete a file and keep it open. Then only the 2 GiB floor holds. On Docker Desktop that floor is about Docker's own disk, not the one of Windows.
- **A very fast writer** between two measurements, which can pass 10 GiB before it is stopped.

## Consequences

- Dependencies are downloaded two or three times in each attempt. There is no cache between runs.
- An agent cannot add a dependency. A person adds it and its lockfile to `main` first.
- A file that an agent puts into a folder setup made is not kept. The agent is told.
- Registries that need a login do not work.
- One sandbox image has one version of Node.js. A project that needs other tools needs an image of the operator's own.

## Alternatives

- **Installing in the runner.** The packages' code would run beside the engines' keys.
- **Letting the agent install.** It would need a way to the registry for the whole run, and it holds the run's token.
- **A cache shared by runs.** One run could change what the next one installs.
- **Trusting `.gitignore`.** An imported project may not ignore `node_modules`, and an agent can edit the file.
- **Skipping setup when no registry is listed.** The tests would then fail with an error that says nothing about the cause.
