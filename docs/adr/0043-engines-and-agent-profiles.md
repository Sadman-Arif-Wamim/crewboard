# 43. Engines on the runner, and agent profiles

- Status: Accepted
- Date: 2026-12-21
- Amends: [ADR 0026](0026-runner-pairing.md), [ADR 0027](0027-stage-jobs-and-the-runner-claim-protocol.md), [ADR 0029](0029-runs-push-their-branch-as-a-bundle.md)
- Amended by: [ADR 0044](0044-role-contracts-and-agent-conformance.md), which records a crashed engine's exit status in the result, [ADR 0045](0045-agent-sandbox.md), which runs engines in a sandbox and adds `allow_hosts`, [ADR 0046](0046-runner-secrets-and-redaction.md), which adds a secrets file and quotes a sandboxed engine's error output in the result, and [ADR 0047](0047-reference-agent-and-plain-settings.md), which adds plain settings, `set_env`
- Amended by: [ADR 0049](0049-run-limits-and-usage.md), the profile also holds each role’s limits, and [ADR 0050](0050-waiting-clocks-and-a-second-test-run.md), waiting no longer uses up the stage’s time

## Context

A runner ran one agent, set by two environment variables, and the server knew nothing about it. An organization with two agents could not say which one plans, builds or checks, and a runner whose agent was not installed claimed jobs only to fail them.

An agent's command, its arguments and its variables describe someone's own machine and often hold a secret. The server must be able to choose an agent without ever learning any of them.

## Decision

**An engine is a name for an agent's command.** The operator lists engines in a JSON file on the runner's machine, named by `CREWBOARD_RUNNER_CONFIG_FILE`:

```json
{
  "engines": [
    {
      "name": "example",
      "command": ["/usr/local/bin/example-agent", "--acp"],
      "pass_env": ["EXAMPLE_API_KEY"]
    }
  ]
}
```

`pass_env` names variables and never holds their values. The program is an absolute path or a name found on `PATH`; a relative path is refused, because it would resolve inside the workspace, which the project controls. `CREWBOARD_` variables are refused. `sim`, the built-in simulated agent, is always there and its name is reserved. An invalid file stops the runner, with a message that says where the fault is and never what is written there. The file replaces `CREWBOARD_RUNNER_AGENT_COMMAND` and `CREWBOARD_RUNNER_AGENT_PASS_ENV`: a runner that still sets either refuses to start and names the file, so it never falls back to the simulation unnoticed.

**Only names leave the runner.** Pairing and every claim send the names of the engines the runner can start, and nothing else about them. An engine's error output stays in the runner's log. Parts of its command and values of its variables that are 8 characters or longer are removed from progress, messages and test output, as the capability token already was; shorter ones would remove ordinary words.

**A runner offers only engines that can start.** At startup it checks that each engine's program exists and its variables are set. It leaves out any that fail and logs which and why, naming the variable and never its value. An engine may still fail later: its program does not start, or it ends, breaks the protocol or runs out of time before it answers `initialize`. That job then fails with `engine_unavailable`, and the runner stops offering the engine until it restarts, so a broken runner cannot claim and fail every job. The failure is retried, because another runner may have an engine that works. The runner never runs another engine in its place.

**The server keeps each runner's latest list.** A claim replaces it when it differs. A claim that names no engines comes from an older runner, which has `sim` only, so that is what is stored. An empty list is valid: nothing on that runner works, and it claims nothing.

**An agent profile says which engines may fill each role.** The roles are `planner`, `builder` and `qa`. Each organization has one profile, with 1 to 8 engines per role in order of preference. Without one, every role is `sim`, as before. Members read it at `/v1/orgs/{org_id}/agent-profile`; admins replace it with the `ETag` they read in `If-Match`, so two admins never overwrite each other unseen. Each edit appends `agent_profile.updated`.

**The claim matches roles with engines.** A job's role is fixed when it is queued. Its engine is chosen when it is claimed: the role's first engine that the claiming runner has. So editing the profile frees jobs that already wait. The claim still locks the oldest suitable job with `SKIP LOCKED` and grants the next fencing token, and every later write is checked against that token (ADR 0027). A job whose lease ran out may be abandoned by any runner, whatever its engines; otherwise one whose only suitable runner died would stay leased.

**The order applies to each runner alone.** A runner that has only a role's second choice can claim a job before a runner that has the first. The profile says what may do the work and what each runner prefers, not which runner gets it.

**The engine is recorded.** The job keeps it, the claim returns it, and `stage_job.claimed` version 3 holds it. Events otherwise hold IDs only (ADR 0027); a name an operator chose for a program is a deliberate exception, because the history is of little use without it. Older claims upcast to null.

## When a job waits

A queued job whose role has no engine on any paired runner says so: "Waiting for a runner with: alt-sim". An offline runner still counts as paired, since it may come back.

Waiting uses up the stage's time. Each attempt has the stage's `timeout_minutes`, which starts when the job is queued: 60 minutes for build and QA in the default pipeline, and 60 for a planner. Both have 3 attempts. An attempt that runs out is replaced by a new job, and the ticket's history shows "Stopped waiting for the build stage". After the third, about three hours with the defaults, the ticket is Blocked with the reason `The stage "build" did not finish in time.`, and a brief shows that its planning failed. Neither mentions the missing engine.

## Consequences

- With no configuration file and no profile, a runner offers `sim`, every role wants `sim`, and jobs run as they did.
- A profile can name an engine no runner has. The Agents page says so and accepts it, so a profile can be set before its runner is paired.
- An engine that an operator repairs is offered again only after the runner restarts.
- The server is upgraded before the runners. An older runner still works, and is taken to have `sim` only. A newer runner with an older server would fail its jobs, because their claims name no engine.
- Follow-up (P2-08): waiting for a runner should not use up the stage's time.

## Alternatives

- **Engines configured on the server.** One place to edit, but the server would hold commands it runs on other people's machines, and their secrets. A compromised server could then run anything on every runner.
- **Choosing the engine when the job is queued.** The claim would be a plain match, but jobs already waiting would not follow an edited profile, and the server cannot know then which runner will ask.
- **Preferring the runner with the first choice.** It would need the server to hold a job back in case a better runner asks, and a job could wait for one that is offline.
- **Falling back to another engine after a failed start.** The work would be done by an agent the claim did not record.
