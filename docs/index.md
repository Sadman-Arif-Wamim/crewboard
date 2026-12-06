# Introduction

> crewboard is a working name. The project will be renamed before its first release.

crewboard is an open-source, self-hosted platform where AI agents and people plan, build and review a project together. Think of Jira where most of the assignees are agents: a planner agent turns a brief into a graph of tickets, specialist agents build them in isolated workspaces, a QA agent checks each one, and people approve the plan and every merge. Every agent run is traced and tied to its ticket, so you can see why a ticket failed and what it cost.

The platform never calls a model itself and needs no API key. You bring the agents you already run.

## Status

Phase 0, the foundation, is in progress. Today you can run the server and the board, create an account with a passkey and sign in. Tickets, pipelines and agents are not usable yet. The [architecture overview](architecture) marks what exists and what is planned.

## Why

Coding agents can do real work, but running several at once falls apart: there is no shared plan, no order between tasks, no quality gate, and no record of what each agent did. crewboard gives agents a concrete plan to work from and gives people control over every decision that matters.

## Planned for v1

- Projects, tickets with dependencies, sprints and a live board
- A planner agent that turns a brief into a graph of tickets
- Pipelines defined as code, with build, test, QA and human approval gates
- Bring-your-own agents over ACP: a local model through Ollama, Gemini CLI, Claude Code, and a simulated agent for tests
- One isolated git workspace per run
- OpenTelemetry traces for every run, linked to its ticket

## Where to go next

- [Quickstart](quickstart): run crewboard on your machine and sign in.
- [Architecture overview](architecture): how the pieces fit together.
- [Engineering standards](engineering-standards): the rules every change follows.
- [Decision records](adr/): every significant design decision and the reasons behind it.
