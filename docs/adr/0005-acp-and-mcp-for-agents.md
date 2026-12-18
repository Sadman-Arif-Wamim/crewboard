# 5. ACP to drive agents, MCP for the board's tools

- Status: Accepted
- Date: 2026-12-04
- Amended by: [ADR 0037](0037-planner-runs-and-plan-approval.md)

## Context

crewboard must work with many agents (Claude Code, Gemini CLI, local models through Ollama, and more each month) without a custom integration for each one. Agents also need a safe, narrow way to read their ticket and report back. The platform itself must never call a model or require an API key, so that running it costs nothing.

## Decision

- **Runners are ACP clients.** The Agent Client Protocol, created by Zed, standardises how a client starts an agent, hands it a task and receives its messages and tool calls. A runner launches any ACP-compatible agent; agents without native support connect through adapters.
- **The platform exposes an MCP server per run.** It is scoped by a short-lived token to one ticket and offers only the board tools that run may use: `get_ticket`, `list_dependencies`, `post_progress`, `attach_artifact`, `request_review` and `ask_human`. A planner's run, scoped to one brief instead, offers only `propose_plan` (ADR 0037). It targets MCP revision 2026-07-28, which is stateless and carries W3C trace context with each request.
- **A2A is deferred to phase 3**, for agents hosted on other servers that want to take tickets.
- **A simulated ACP agent** in `packages/sim` replays recorded sessions. It is used for all automated tests, load tests and the public demo.

## Consequences

- One integration covers every ACP-compatible agent.
- Agents never touch the database or the workflow engine; their only access is a narrow, expiring, audited tool list.
- Tool calls join the run's trace through the trace context in MCP requests.
- Some agents reach ACP through adapters. Adapter versions are pinned and isolated in the runner so a breaking adapter release cannot spread.
- Which agents a user can run, and what they cost, depends on the agents installed on their own machine, not on crewboard.

## Alternatives considered

- **A custom integration per agent.** N integrations to build and maintain.
- **Driving agent CLIs through a terminal and parsing their output.** Brittle and breaks with every CLI update.
- **Calling model APIs directly from the platform.** Requires API keys and spending, and locks the platform to particular vendors.
