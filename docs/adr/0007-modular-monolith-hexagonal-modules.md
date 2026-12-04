# 7. A modular monolith built from hexagonal modules

- Status: Accepted
- Date: 2026-12-04

## Context

crewboard has distinct concerns (tickets and the graph, pipelines, leases, agents, identity) and three runtime roles (API server, workflow worker, agent runner). It is built by one person now and should be easy for contributors to work on later. Microservices would add network failures, distributed transactions and deployment overhead long before there is a scaling reason. A monolith without boundaries, on the other hand, decays into a tangle that cannot be split when a reason does appear.

## Decision

crewboard is one codebase with strict internal boundaries:

- **Hexagonal modules.** Business rules live in `packages/domain` as pure functions. Use cases live in `packages/app` and depend only on ports, which are interfaces the app defines (`TicketRepository`, `EventStore`, `Clock`). Adapters such as `packages/db` implement those ports.
- **Functional core, imperative shell.** A use case loads state through ports, asks the domain for a decision, then persists the decision in one transaction. The domain never performs I/O.
- **Dependencies point inward:** `kernel <- domain <- app <- adapters <- apps`. Each package exposes only its `exports` map. `pnpm check:boundaries` reads the workspace's package graph and fails CI on any edge that points outward or skips the public API.
- **Three processes, one codebase.** `apps/server`, `apps/worker` and `apps/runner` are composition roots. They wire adapters to ports by hand, with no DI container.

## Consequences

- One deploy, one database transaction per decision, and no network calls between modules.
- The domain and app layers can be tested, and simulated (ADR 0012), without any infrastructure.
- Boundaries are checked by a tool, not by memory, so they survive contributors and deadlines.
- If a module later needs to scale on its own, it can be extracted along an existing port without a rewrite.
- Hand-written wiring in composition roots is more verbose than a container, and that is accepted in exchange for having nothing hidden.

## Alternatives considered

- **Microservices from day one.** Network failure modes, versioned contracts between services and more infrastructure, with no load to justify them.
- **A layered monolith without enforced boundaries.** Fast at first; in practice the layers leak within months.
- **A DI container with decorators.** Hides the object graph and ties the domain to a framework.
