# 44. Role contracts, and agents that misbehave

- Status: Accepted
- Date: 2026-12-22
- Amends: [ADR 0029](0029-runs-push-their-branch-as-a-bundle.md), [ADR 0031](0031-mcp-server-for-agents.md), [ADR 0043](0043-engines-and-agent-profiles.md)
- Amended by: [ADR 0045](0045-agent-sandbox.md), which adds the sandbox this record says is missing
- Amended by: [ADR 0049](0049-run-limits-and-usage.md), every engine is held to its role’s limits

## Context

What a planner, a builder or a QA agent is told lived in the runner's code. What it may do was split between the server, which chose the tools in its token, and the runner, which judged its permission requests by path alone. Nothing recorded which instructions a job had run with, so a change to them could not be told apart from a change in the agent.

Any agent can now be configured as an engine. The simulated one behaves; others may ask for things outside the workspace, crash, send too much, or say nothing for ever.

## Decision

**A contract is a versioned file per role**, in `packages/role-contracts`. It holds the role's instructions, its board tools, whether it may change files, run commands or use the network, and what its result must be. A released version is never edited: a test pins the hash of each, and a change is a new version.

**The server chooses and records the version when a job is claimed,** and sends the instructions and permissions with the claim. The capability token's tools come from the recorded version, so the contract is their only source. A job claimed before versions were recorded is read as version 1.

**Untrusted text sits between tags nobody could have guessed.** The ticket, the last report and the brief each go in a block whose tag carries a random ID made for that job, such as `<ticket-3f9a…>`, and the instructions name it. Text that holds `</ticket>`, in any spelling, cannot close its block. It is not escaped, so the agent reads exactly what the person wrote.

**The runner answers what an agent asks by the contract, then by the path:**

| Request                                       | Allowed when                                                      |
| --------------------------------------------- | ----------------------------------------------------------------- |
| Read or search                                | Every path is inside the workspace                                |
| Edit, delete, move, `fs/write_text_file`      | The role may change files, and every path is inside the workspace |
| Run a command                                 | The contract allows commands; none does today                     |
| Use the network                               | The contract allows the network; none does today                  |
| Anything else, or a request that says no kind | Never                                                             |

A tool call is held to every kind the agent has given it, so a command cannot be renamed an edit. The planner may not change files. Terminals are never offered, and a request for one is refused.

**Every permission decision is recorded** in the job's progress and the runner's log, and so is every file or terminal request that is refused. A refusal does not end the job. The job's result carries how many requests were allowed and refused, which the run page shows even after the progress is deleted. A tool of the board that the role was not given is recorded too, as a refused call.

**An agent that sends no ACP message for ten minutes is stopped.** The runner cancels its turn, then ends its program, and the job ends as failed, so its lease is freed at once and the stage's retry policy applies. `CREWBOARD_RUNNER_AGENT_SILENCE_TIMEOUT_MS` changes the time. The stage's timeout still applies.

**A failed job says how its agent ended:** `agent_silent`, `agent_crashed` with the exit status, `agent_message_too_large`, `agent_stopped` when it refused, was cut short or cancelled its own turn, `agent_timed_out`, or `agent_failed` for the rest.

**A conformance suite plays each of these** with a scripted agent, a real program that speaks raw ACP. It needs no Docker, network or model.

## What this does not stop

These rules answer an agent that asks. Nothing makes an agent ask. It is a program running as the runner's user: it can open any file that user can, start any program and use the network, and the runner will neither see nor record it. The totals count requests, not actions.

**This is not a sandbox.** An operator should configure only engines they would run themselves on that machine. Isolation is separate work, still to come.

## Consequences

- Changing a role's instructions or permissions is a new file and a new version, visible on every job that ran with it.
- A silent agent and a slow one look the same. A call of the board's tools goes straight to the server, so it does not count as a message. An operator whose model thinks for longer raises the setting.
- What a configured engine wrote before it crashed stays in the runner's log, as ADR 0043 decided. The result has its exit status.
- An agent that never says what kind of call it asks about is refused each time. That is a fault in the agent, and the progress shows it.
- The server is upgraded before the runners. An older runner ignores the contract and uses its own instructions, although the job records a version. A newer runner cannot read an older server's claims.
- [ADR 0055](0055-telling-agents-about-a-project.md) releases version 2 of all three contracts.

## Alternatives

- **Contracts in the database, edited by an organization.** Useful later, but a contract also decides what a token allows, so it should change through review.
- **Escaping tags in the untrusted text.** It changes what the person wrote, and every spelling must be thought of.
- **Recording decisions in the event log.** An agent could then add as many events to an organization's feed as it likes. Progress is already limited and deleted after a time.
- **Abandoning a silent job.** That word is for jobs whose lease ran out or that were superseded. This one ended for a known reason.
- **Failing the job on the first refusal.** An agent often asks for more than it needs and goes on well without it.
