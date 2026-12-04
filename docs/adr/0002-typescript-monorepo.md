# 2. TypeScript end to end in one pnpm monorepo

- Status: Accepted
- Date: 2026-12-04

## Context

crewboard has an API server, a workflow worker, a runner that drives agents, a web board and a CLI. They share types: tickets, events, pipeline definitions and API contracts. The agent protocols the platform depends on, ACP and MCP, both have official TypeScript libraries. An open-source project also benefits from a language that many contributors already know.

## Decision

All of crewboard is written in TypeScript 7, in strict mode, running on Node.js 26 LTS, using ES modules only.

The code lives in one pnpm workspace monorepo, with deployable programs in `apps/` and shared libraries in `packages/`. The API's OpenAPI description is generated from its Zod schemas, and the TypeScript SDK used by the web board and the CLI is generated from that description.

## Consequences

- A change to a shared type is checked across the server, worker, runner and board in one build.
- One CI pipeline, one set of tooling and one dependency policy.
- Node.js runs JavaScript on one thread. crewboard's work is mostly I/O, so this is acceptable; any CPU-heavy work later moves to worker threads.
- TypeScript 7.0 ships without a programmatic API; 7.1 restores it and was in beta in November 2026. Until 7.1 is stable, `tsc` runs TypeScript 7 for type checking, while type-aware linting runs typescript-eslint against Microsoft's `@typescript/typescript6` compatibility package.
- typescript-eslint loads TypeScript through a peer dependency named `typescript`, so the root `typescript` dependency is aliased to `@typescript/typescript6`. TypeScript 7 is installed under the `typescript7` alias, and `pnpm typecheck` calls its `tsc` explicitly. pnpm overrides do not apply to peer dependencies, so they cannot do this instead. Both aliases are removed once TypeScript 7.1 is stable.

## Alternatives considered

- **Go for the back end, TypeScript for the board.** Two languages, duplicated types and fewer contributors who know both. Go is better used for the separate observability platform.
- **One repository per app.** Changes that cross the API boundary would need coordinated releases.
- **Nx or Turborepo.** More tooling than the project needs today. Turborepo can be added later for build caching if CI becomes slow.
