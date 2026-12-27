# 45. A sandbox for agents and tests

- Status: Accepted
- Date: 2026-12-22
- Amends: [ADR 0029](0029-runs-push-their-branch-as-a-bundle.md), [ADR 0043](0043-engines-and-agent-profiles.md), [ADR 0044](0044-role-contracts-and-agent-conformance.md)
- Amended by: [ADR 0046](0046-runner-secrets-and-redaction.md), under which the gateway removes secrets from what agents send to the board's tools

## Context

An agent was a program running as the runner's user. It could read the runner's credential, other jobs' workspaces and the runner's memory, use the network, and leave a process behind to read the next job. So could a project's tests, which run code an agent wrote. ADR 0044 said plainly that nothing stopped this.

A sandbox has to work on an unmodified Docker Desktop for Windows and in GitHub's CI, without a privileged container, the Docker socket, or a weakened seccomp or AppArmor profile.

| Option                                      | Why not, or why                                                                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| bubblewrap or namespaces inside the runner  | Docker's seccomp profile allows them only with `CAP_SYS_ADMIN`                                                                                    |
| Landlock inside the runner                  | Allowed, but Node.js cannot call it without a native helper, and it leaves memory, processes and most of the network unlimited                    |
| A new container per job                     | The runner would need the Docker socket, which is root on the machine                                                                             |
| gVisor or a virtual machine                 | Stronger, but neither is part of an unmodified Docker Desktop                                                                                     |
| **One separate container, emptied per job** | **Chosen.** Plain Compose settings. The kernel separates it from the runner's files, processes and network, and a launcher clears it between jobs |

## Decision

**Agents and tests run in a `sandbox` container beside the runner.** The runner keeps its credential, its repositories and every git command in its own container. The two share one folder, the job's workspace, and a network with nothing else on it.

**A small launcher starts the programs.** It takes one order at a time from the runner over TCP, runs the program as the unprivileged user `node` with its streams on the connection, and answers when it ends. It is root in its container, with only `SETUID`, `SETGID` and `KILL`; the programs get no capability and can gain none. When a program exits, or the runner goes, it kills every other process with one call that no fork can outrun, waits until none is left, empties the temporary folders, and only then answers. If it cannot, it stops, and Docker starts the container afresh. Linux can answer that one call with `EACCES` although it worked: AppArmor protects the container's health check, which Docker starts from outside, during its first moments. So the launcher goes by which processes it still sees, not by that answer.

**The launcher checks its container and refuses to serve in a weaker one:** exactly those capabilities, `no-new-privileges`, a seccomp filter, a read-only system, limits on memory and processes, and no route out.

**The launcher needs no shared secret.** Only the runner is on its network, and nothing else in the sandbox is alive between programs. While a program runs, it takes no connection. An order must repeat a value the launcher sent on that connection, so bytes left behind by a dead process are not an order. Programs run as another user, so they cannot signal, trace or read it.

**There is one workspace folder, used by one job at a time.** The sandbox empties it, as its owner, before and after each job. The runner never deletes what an agent left.

**The network has no way out, and the runner is the gate.** Docker's network is `internal` with the isolated gateway mode, so there is no route, no outside name lookup, and no address of the host's. While an engine runs, the runner listens there on a random port and passes on:

- `/mcp`, to the organization's MCP address and no other;
- connections to the addresses in the engine's `allow_hosts`, each an exact host and port. The runner compares what the operator wrote and looks the name up itself. It logs each refusal.

Tests get neither. Servers a program starts on `localhost` work.

**The runner checks the sandbox before it trusts it.** After each start of the launcher, a program inside must fail to reach the crewboard server directly and to look up an outside name. Until that passes, or while the sandbox is unreachable, the runner claims no job. It logs the reason once.

**Without a sandbox, a runner does little:**

| Setting                                   | `sim` | Configured engines | Tests                                          |
| ----------------------------------------- | ----- | ------------------ | ---------------------------------------------- |
| `CREWBOARD_RUNNER_SANDBOX`                | Yes   | Yes                | Yes                                            |
| Neither                                   | Yes   | Not offered        | The stage fails first, as `engine_unavailable` |
| `CREWBOARD_RUNNER_UNSAFE_NO_SANDBOX=true` | Yes   | Yes, uncontained   | Yes, uncontained                               |

Both settings together are refused. The Compose runner always has its sandbox.

**The workspace is still hostile when the program is dead,** because the runner then works on it:

- git runs what a nested repository's configuration names. If the project has a submodule `sub`, an agent can write `sub/.git` with a filter, and `git add` starts that command in the runner. So before any git command the runner removes every `.git` below the top level, in any letter case, and notes it in the run's progress.
- No run may add a submodule or move one to another commit. The runner refuses, and so does the server when the branch arrives. Submodules a project already has are left alone.
- Files an agent asks for over ACP are opened without waiting and without following a link, and used only if they are regular files whose real path, asked of the open file, is inside. A named pipe cannot hang the runner, and a folder swapped for a link cannot lead it outside.

## What this does not stop

- **A hole in the Linux kernel or in Docker.** Containers share the machine's kernel. A virtual machine would be stronger.
- **Sending things to an allowed address.** An agent can send the project's code, and any variable in its `pass_env`, to any address its engine may reach. List few, and give it a key that can be revoked and has a spending limit.
- **Bad work.** An agent can still write harmful code into the branch. Review is what answers that, and tests passing in the sandbox say nothing about what merged code does elsewhere.
- **Reading its own run's token.** The agent needs it for the board's tools. It is limited to its ticket and expires (ADR 0011).
- **Using up the workspace's disk.** The volume has no size limit. Since [ADR 0054](0054-installing-a-projects-dependencies.md) the launcher measures the job's files and stops a program above 10 GiB.
- **Slowing the machine** within 2 GiB, 2 processors and 512 processes.
- **Anything, with the unsafe setting.**

A hostile agent runs in CI on amd64 and arm64. Each attack must succeed beside the runner and fail in the sandbox, as an agent and as a project's tests.

## Consequences

- Real agents are installed in an image built from the sandbox's, not the runner's.
- Docker Engine 28 or later is required, for the isolated gateway mode.
- An agent must honour `HTTP_PROXY` and `HTTPS_PROXY` to reach its model.
- The workspace has no git history the agent can use: its `.git` names a folder only the runner has. [ADR 0055](0055-telling-agents-about-a-project.md) decides that agents see no history for now.
- One sandbox serves one runner, which runs one job at a time.
- Follow-up (P2-09): tests cannot install an imported project's dependencies. That needs a setup step of its own, with a list of registries it may reach. Done in [ADR 0054](0054-installing-a-projects-dependencies.md).
- Follow-up (P2-05): what a program prints may hold the operator's keys, and the runner redacts only values it knows.

## Alternatives

- **Rules by address in a firewall.** They need `NET_ADMIN`, and names change their addresses.
- **A separate proxy container.** One more service to run and trust, that would have to be told about each run.
- **A shared secret for the launcher.** It would protect against another machine on the network, and there is none.
- **Letting tests run without a sandbox, with a warning.** They run what the agent wrote, so the agent would only have to wait for them.
