# 49. What a run may use, and what it used

- Status: Accepted
- Date: 2026-12-24
- Amends: [ADR 0029](0029-runs-push-their-branch-as-a-bundle.md), [ADR 0037](0037-planner-runs-and-plan-approval.md), [ADR 0038](0038-members-read-run-progress.md), [ADR 0040](0040-telling-agents-their-stage-and-attempt.md), [ADR 0043](0043-engines-and-agent-profiles.md), [ADR 0044](0044-role-contracts-and-agent-conformance.md), [ADR 0047](0047-reference-agent-and-plain-settings.md)

## Context

An agent that has lost its way does not stop by itself. Until now a run ended at its stage's timeout or after ten silent minutes. An agent could take thousands of steps, or send output without end, for an hour. Nobody could see how much a run had used.

Agents come from several vendors, so the limits must hold without an agent's help.

## Decision

**Each role has three limits, in the agent profile.** An admin edits them on the Agents page beside the role's engines.

| Limit  | What counts                                                                                        | Planner | Builder and QA | May be set to |
| ------ | -------------------------------------------------------------------------------------------------- | ------- | -------------- | ------------- |
| Time   | The agent's turn, from its prompt to its answer. Not the wait, the setup or the tests              | 30 min  | 60 min         | 1 to 110 min  |
| Steps  | The different tool calls the agent reports, or its requests to the runner if those are more        | 200     | 300            | 1 to 10,000   |
| Output | Every byte the agent sends over ACP in its turn. What it writes to its error output does not count | 64 MiB  | 64 MiB         | 1 to 256 MiB  |

A tool call that is reported again as it goes on is one step. Requests to the runner are to read or write a file, to ask for permission and to open a terminal. They count because an agent need not report tool calls. One ACP message may already have 8 MiB, which is why output is not smaller. A turn is shorter than 110 minutes because the run's board token lasts two hours ([ADR 0031](0031-mcp-server-for-agents.md)). A stage's `timeout_minutes` shortens the turn when it is less than the role's limit.

**The runner counts and enforces.** It works the same for every engine. A run may use exactly its limit; one more step or byte ends it. The runner then asks the agent to cancel, waits the five seconds it always did, and stops the program. The job fails as `time_limit_reached`, `step_limit_reached` or `output_limit_reached`, with a message such as "Limit reached: steps (300)." Its session entries are kept. The stage's retry policy decides whether there is another attempt. `agent_timed_out` now means only that an agent did not start.

**A run keeps the limits it started with.** The claim answers them, and the job stores them. An edit of the profile applies to the next claim.

**The agent is told its limits, and need not care.** They are in `session/new`, in `_meta` at `crewboard/limits`: `time_ms`, `steps` and `output_bytes`. The reference agent keeps inside five sixths of the time and of the steps, and a quarter of the output for the files it writes. So it ends first and can say what it was doing. Its usual limits, 50 minutes or 25 for a planner, are already inside the defaults.

**Token counts are the engine's word.** The pinned ACP SDK has usage types, but only in its unstable schema. Two agents, `claude-agent-acp` 0.119.2 and `gemini-cli` 0.74.1, already put totals in their answer to the prompt, at `_meta.quota.token_count`, and the stable SDK passes `_meta` on. The runner reads both shapes: `totalTokens`, `inputTokens`, `cachedInputTokens`, `cachedWriteTokens` and `outputTokens`, or `input_tokens` and `output_tokens`. The reference agent sends the first, from what its model's server counts. A number counts only if it is whole, not negative and at most a billion; any other is left out. An agent that is stopped at a limit can still report in its answer to the cancellation. Nothing in crewboard is decided by these numbers, and it computes no prices.

**The run page shows it all.** It shows, for example, "124 of 300 steps", so that the defaults can be tuned after real runs. Tokens are labelled "Reported by the engine", or "Not reported". The page and the API also show why a job failed and what its tests printed. All of it is untrusted, and is shown only as text.

## Consequences

- A stage with a `timeout_minutes` over 60 gets 60 minutes for its agent unless an admin raises the role's limit.
- Steps and output are counted as the runner reads them, so an agent may do a little more before it is stopped.
- An agent that puts all its work in one tool call uses one step. Time and output still hold.
- Tool calls at the board's own MCP server count only if the agent reports them. The board has a limit of its own for them (ADR 0031).
- A runner of an earlier release reports no use, and its runs show "Not recorded".
- An engine may report wrong numbers. Nothing here can tell.

## Alternatives

- **Limits per stage, in the pipeline file.** Anyone who can write to the repository could then raise them, agents included.
- **Leaving it to each engine's own settings.** They differ, some have none, and an agent would hold itself to them.
- **An MCP tool with which agents report their tokens.** It would need every agent's help, and tokens would be spent on it.
- **The unstable usage types, or a `_meta` field of our own.** The first may change in any release of the SDK. No agent sends the second.
