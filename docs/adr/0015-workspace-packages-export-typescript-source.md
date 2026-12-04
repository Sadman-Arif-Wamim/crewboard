# 15. Workspace packages export TypeScript source

- Status: Accepted
- Date: 2026-12-04

## Context

The packages in `packages/` are used only inside this workspace: by the apps, by each other and by their tests. None is published. Each one needs an `exports` map (ADR 0007), and that map has to point either at compiled JavaScript or at TypeScript source.

Compiling every package to `dist/` means project references, a build before every type check, test run or app start, and stale output when a build is skipped. Node.js 26 strips erasable TypeScript syntax natively, and Vitest and Vite load TypeScript directly, so compiled output buys nothing while every consumer lives in the workspace.

## Decision

Workspace packages export their TypeScript source.

- `exports` entries point at `.ts` files, for example `"./system": "./src/system.ts"`.
- Imports inside a package use `.ts` extensions. Package `tsconfig.json` files set `noEmit` and `allowImportingTsExtensions`.
- `tsconfig.base.json` enables `erasableSyntaxOnly`, so every file stays strippable: no enums, namespaces or parameter properties.
- `tsc` only type-checks; nothing is emitted.

This was checked on Node.js 26.14.0 before acceptance. A throwaway package that depended on `@crewboard/kernel` through `workspace:*` ran with plain `node main.ts`. pnpm links workspace packages by symlink, and Node resolves them to their real path in `packages/`, where it strips types.

## Consequences

- No build step and no stale output: a change is visible to every consumer immediately.
- Packages cannot use syntax that needs a transform, which the code standards forbid anyway.
- Node refuses to strip types under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), which was also confirmed with `--preserve-symlinks`. Source exports therefore work only while packages are reached through workspace symlinks.
- Container images for the apps must copy the workspace packages they use, not only `node_modules`.

## When to switch to compiled `dist/` builds

A package moves to compiled output, with `exports` pointing at `dist/*.js` and `.d.ts` files, as soon as any of these holds:

- it is consumed from outside the workspace, for example the SDK published to npm;
- it must run where its files end up under `node_modules`, or under a runtime that cannot strip types;
- it needs TypeScript syntax that is not erasable.

Type-checking time alone is not a reason: TypeScript 7's speed makes incremental builds unnecessary at this size. Switching one package does not require switching the others.

## Alternatives considered

- **Compile every package with `tsc -b` and project references.** Correct everywhere, but adds a build to every loop for no benefit today.
- **A bundler or loader such as tsx or tsup.** Another dependency that does what Node.js 26 already does.
