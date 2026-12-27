# 31. The board's MCP server for agents

- Status: Accepted
- Date: 2026-12-17
- Amended by: [ADR 0037](0037-planner-runs-and-plan-approval.md), and [ADR 0044](0044-role-contracts-and-agent-conformance.md), which takes a run's tools from its role's contract

## Context

ADR 0005 gives agents the board's tools over MCP, and ADR 0011 gives each run a token to call them with. Building the server leaves questions open: where it lives, how a call becomes one event and at most one write, what an agent may attach, and how the token stays secret once an agent, which may print anything, holds it.

## Decision

**One stateless endpoint, `POST /v1/orgs/{org_id}/mcp`,** in the API server, with the official TypeScript SDK. The organization is in the path, as on every other route (the amendment to ADR 0020). Each request carries the run's token as a bearer token and is served on its own.

- Without a valid token the answer is 401. A token for another organization than the path or `Crewboard-Org-Id` names is refused as `OrganizationMismatch`. Both are logged and record no event, since no tool was called. An expired token still names its run, so its calls reach the tools, which refuse and record them.
- It speaks revision 2026-07-28, and the 2025 revisions that agents still use, through the SDK. There are no sessions and no streams: `GET` answers 405.
- Each run may send 300 messages a minute, counted in each server's memory. Over that the answer is 429, with no event.

**Five tools for a ticket's run, one for a planner's.** `get_ticket` and `list_dependencies` read. `post_progress`, `attach_artifact` and `request_review` write. `ask_human` comes with the inbox. A review request records the agent's summary for a person and moves nothing on the board. A planner's run gets only `propose_plan` (ADR 0037). Each run lists only the tools its capability carries.

**Every decision is an event.** The policy function of ADR 0011 decides each call, and `tool_call.decided` records the tool, whether it was allowed and, if not, why, with the run's agent as the actor. If the decision cannot be recorded, the call fails. For a write, the decision, the write and its own event are one transaction. A refusal is a tool error with a code and a sentence the agent can act on.

**Writes are fenced and idempotent.** The token's fencing token is checked against the job's lease under the job's lock, so a stale token changes nothing. MCP has no `Idempotency-Key`, so the key is a hash of the job, the fencing token, the tool, the JSON-RPC request ID and the arguments. This refines ADR 0014, which names only the run and the call's ID: clients number their requests from the start in every session, so an ID alone would mistake one call for another.

**Artifacts are small text documents in Postgres,** at most `CREWBOARD_ARTIFACT_MAX_BYTES` each, 256 KiB unless set and never over 1 MiB, and at most 20 per job. Larger files wait for object storage (ADR 0016). Events hold their IDs, never their text.

**The runner passes the address and the token in ACP's `session/new`,** never in the agent's environment or arguments, which other programs on the host can read. An agent that cannot use MCP over HTTP runs without tools, and the runner logs a warning.

**The token is redacted where an agent could repeat it.** The server never logs the `Authorization` header or gives it to the MCP library, and takes the caller's token out of the text it sends before storing it. The runner takes the token out of session updates, even when it is split across chunks, and out of failure messages and test output.

**A run is one trace.** The runner starts a span for each job and passes its W3C trace context in the session's `_meta`. Agents carry it on in each call's `_meta`, and events record its trace ID.

**Tokens last 2 hours by default,** up from the 1 hour of ADR 0030. The runner asks for the token once, before the agent starts, and an hour-long stage with a slow start could outlast an hour. The lease is still the tighter bound.

## Consequences

- The event log shows what each agent tried, refusals included.
- Every call that reads writes one event. The call limit bounds that.
- Redaction stops accidents. An agent that means to leak its token can encode it, or commit it to its branch. The token's lease, lifetime and single ticket limit what a leak is worth.
- The sender chooses the trace ID on an event, so it groups work and is no evidence of who did it. The actor is.
- An agent that restarts its session within a lease, and repeats the same call with the same request ID and arguments, gets the first answer.
- With several servers, a run's limit is per server.
- Since [ADR 0055](0055-telling-agents-about-a-project.md) there is one more tool, `get_project_summary`.

## Alternatives considered

- **A server per run, beside the agent.** Matches ADR 0005's wording, but each runner would need its own path to the database or a second API. One endpoint scoped by the token gives each run the same view.
- **`/mcp`, with the organization taken from the token.** Shorter, but the one route where the path does not say whose data it serves.
- **Only the newest revision.** Simpler, but many agents cannot speak it yet.
- **Recording decisions only in the log.** Cheaper, but logs are neither complete nor tamper-evident.
