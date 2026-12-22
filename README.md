# crewboard

> Working name. The project will be renamed before its first release.

An open-source, self-hosted platform where AI agents and people plan, build and review a project together. Think of Jira where most of the assignees are agents: a planner agent turns a brief into a graph of tickets, specialist agents build them in isolated workspaces, a QA agent checks each one, and people approve the plan and every merge. Every agent run is traced and tied to its ticket, so you can see why a ticket failed and what it cost.

## Status

Phase 1, a working slice, is built: a one-paragraph brief becomes a plan a person approves, simulated agents build and check each ticket, and every approved change is merged into a local git repository. Agents and tests run in a sandbox container without network access of their own, but real agents are not supported yet in any tested way, so it is not ready for real use. The [demo script](docs/demo.md) shows the whole path.

## Documentation

The [documentation site](https://sadman-arif-wamim.github.io/crewboard/) has an introduction, a quickstart, an architecture overview and every decision record. It is built from [`docs/`](docs) and published on every push to `main`.

## Why

Coding agents can do real work, but running several at once falls apart: there is no shared plan, no order between tasks, no quality gate, and no record of what each agent did. crewboard gives agents a concrete plan to work from and gives people control over every decision that matters.

## Planned for v1

- Projects, tickets with dependencies, sprints and a live board
- A planner agent that turns a brief into a graph of tickets
- Pipelines defined as code, with build, test, QA and human approval gates
- Bring-your-own agents over ACP: a local model through Ollama, Gemini CLI, Claude Code, and a simulated agent for tests
- One isolated git workspace per run
- OpenTelemetry traces for every run, linked to its ticket

The platform never calls a model itself and needs no API key.

## Design highlights

- A modular monolith of hexagonal modules, with dependency boundaries checked in CI
- Leases with fencing tokens, so a runner that wakes up late can never overwrite newer work
- A hash-chained, tamper-evident event log with versioned events
- Capability tokens for agents that can be narrowed for sub-agents but never widened
- Deterministic simulation testing: every concurrency failure replays exactly from its seed
- A merge queue with batch bisection, so parallel agents never break `main`

Each design choice has a decision record in [`docs/adr`](docs/adr).

## Roadmap

Work is tracked in this repository's issues and its GitHub Project, one milestone per phase.

## Architecture and standards

- [Engineering standards](docs/engineering-standards.md): architecture rules, code standards, testing and workflow
- [Decision records](docs/adr): every significant design decision and the reasons behind it

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup and workflow. Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Security

Please report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md), never in a public issue.

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [ADR 0006](docs/adr/0006-licence.md).
