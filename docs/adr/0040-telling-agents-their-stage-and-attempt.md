# 0040. Telling an agent its job's stage and attempt

- Status: Accepted
- Date: 2026-12-19
- Amended by: [ADR 0048](0048-planner-and-qa-with-small-models.md), a QA job is also told which files the work changed
- Amended by: [ADR 0049](0049-run-limits-and-usage.md), the agent is also told its limits

## Context

A simulated agent picks its script from a line of its prompt, and a ticket's build, QA check and retries all get the same ticket text. The demo needs a QA session that changes nothing and a build that fails once and then passes. The agent keeps nothing between jobs: each job starts its own process in its own workspace.

## Decision

- **The runner says both in `session/new`.** Its `_meta` holds `crewboard/stage` (`build`, `qa` or `plan`) and `crewboard/attempt` (1 for a stage's first), beside the trace context ([ADR 0039](0039-one-trace-per-run)). The names are prefixed so they cannot clash with another ACP extension's.
- **They are information, not authority.** What a run may do still comes only from its capability token ([ADR 0011](0011-capability-tokens-for-agents)). An agent may ignore both.
- **A script may have variants.** `qa` steps are played for a QA stage, and `first_attempt` steps for any other stage's first attempt; otherwise `steps` are played.

## Consequences

- The simulated agent stays deterministic: the script, the seed, the stage and the attempt decide what it sends.
- A ticket sent back to build starts a new run at attempt 1, so a script with `first_attempt` steps plays them again.
- Any agent can read the two values, for example to check rather than build.

## Alternatives considered

- **A marker file outside the workspace** that the agent leaves on its first attempt: hidden state that makes a second demo run behave differently from the first.
- **Lines in the prompt:** ticket text is in the prompt too, so an agent could not tell the runner's words from a person's.
- **One script per stage, named in the pipeline file:** a schema change for what only the simulated agent needs.
