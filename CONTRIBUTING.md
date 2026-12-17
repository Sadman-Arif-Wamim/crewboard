# Contributing to crewboard

Thank you for helping. This guide covers how to set up, how to pick something to work on, and how a change gets merged. The rules for the code itself are in the [engineering standards](docs/engineering-standards.md), and the reasons behind the larger choices are in the [decision records](docs/adr). Read both before your first change.

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md). To report a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

## Set up

You need:

- **Node.js 26.** The exact major version is in [`.nvmrc`](.nvmrc); `nvm use` or `fnm use` picks it up.
- **pnpm 10.34.9**, the version in the `packageManager` field of [`package.json`](package.json). Node.js no longer ships Corepack, so install it directly: `npm install --global pnpm@10.34.9`.
- **gitleaks**, which the pre-commit hook uses to scan staged changes for secrets. Install it from the [gitleaks releases](https://github.com/gitleaks/gitleaks/releases).

Then, from a clone of the repository:

```bash
pnpm install
git config core.hooksPath .githooks
```

The second command turns on the two hooks in [`.githooks/`](.githooks): `pre-commit` scans for secrets, and `commit-msg` checks the commit message rules below.

## Checks

Run these before you push. CI runs the same ones on every pull request.

```bash
pnpm format:check        # Prettier; pnpm format fixes it
pnpm lint
pnpm typecheck
pnpm check:boundaries    # dependency rule between packages (ADR 0007)
pnpm test                # unit and property tests
pnpm test:mutation       # Stryker; fails below a mutation score of 80%
pnpm test:e2e            # browser tests: builds the board and runs Playwright against it
pnpm docs:build          # the docs site in docs/; fails on a dead link
```

`pnpm docs:dev` serves the docs site with live reload while you edit `docs/`.

The browser tests need Chromium once: `pnpm --filter @crewboard/web exec playwright install chromium`. They serve the production build with the server's real headers and answer API requests themselves, so they need no database. A test fails if the page reports a Content-Security-Policy violation.

`pnpm --filter @crewboard/web run test:e2e:real` runs the end-to-end tests against the real stack instead: it starts the Compose stack, rebuilding the server and worker images, waits until every service is healthy, then checks the worker and server health and signs up and in with a virtual passkey. It needs Docker and Chromium, and leaves the stack running.

CI also checks that every commit is signed off (`pnpm check:dco <base>..<head>` runs the same check locally), scans the pull request's commits with gitleaks, and runs CodeQL.

## Run the server

The server needs the services in the [Compose stack](deploy/compose/README.md), which needs Docker. The stack also runs its own server and worker, built from the checkout, and applies the migrations. To run them from source with hot reload instead, stop the stack's copies first, so the ports are free:

```bash
docker compose -f deploy/compose/compose.yaml up -d
docker compose -f deploy/compose/compose.yaml stop server worker
cp apps/server/.env.example apps/server/.env
mkdir -p /tmp/crewboard-example/repos
pnpm --filter @crewboard/server dev
```

Before the last command, put a signing key of your own in `apps/server/.env` as `CREWBOARD_CAPABILITY_PRIVATE_KEY`: `node apps/server/src/capability-key-cli.ts` prints a new one. The server signs runs' capability tokens with it ([ADR 0011](docs/adr/0011-capability-tokens-for-agents.md)) and refuses to start with the example file's placeholder. Never commit a key, not even a fake one; tests make their own when they run.

The server refuses to start unless it can read the repositories folder, `CREWBOARD_REPOS_DIR` ([ADR 0028](docs/adr/0028-runners-fetch-repositories-as-bundles.md)). The worker creates that folder too, but `pnpm dev` starts both at once, so create it first.

After adding a migration, apply it with `CREWBOARD_MIGRATION_DATABASE_URL=postgres://postgres:dev-only-postgres-password@127.0.0.1:5432/crewboard pnpm --filter @crewboard/db migrate`, or by restarting the stack's `migrate` job. Migrations run as the Postgres superuser; the server connects as `crewboard_app`, which row-level security applies to, and refuses to start as a superuser. The rules for writing migrations are in [`packages/db/migrations/README.md`](packages/db/migrations/README.md).

It listens on <http://127.0.0.1:8080>: `/healthz` reports that the process is up, `/readyz` that it can reach Postgres, and `/openapi.json` describes the API. With the stack running, `pnpm test:integration` runs the integration tests; set `CREWBOARD_DATABASE_URL` to the value in `apps/server/.env.example` and `CREWBOARD_MIGRATION_DATABASE_URL` to the superuser URL above first. The database package's tests start their own Postgres with Testcontainers, so they need Docker too.

## Run the board

The board (`apps/web`) is a Vite app. With the server running as above:

```bash
pnpm --filter @crewboard/web dev
```

It serves <http://localhost:5173> and passes `/v1` requests to the server on port 8080, so the page and the API share an origin, as in production. `pnpm dev` starts the server, the worker and the board together.

In production the server serves the board itself: `pnpm build` writes `apps/web/dist`, and setting `CREWBOARD_WEB_ROOT` to that folder's absolute path makes the server serve it, with a strict Content-Security-Policy.

## Sign in locally

crewboard signs people in with passkeys only ([ADR 0020](docs/adr/0020-passkeys-for-sign-in.md)). Use Chrome's virtual authenticator, never a real account, device or biometric: its keys are throwaway and disappear when you remove it.

1. Start the server and the board as above. `apps/server/.env.example` sets `CREWBOARD_WEBAUTHN_RP_ID=localhost` and allows the origins `http://localhost:5173` and `http://localhost:8080`; the server refuses to start without a relying-party ID and allowed origins.
2. Open <http://localhost:5173> in Chrome. Use `localhost`, not `127.0.0.1`: passkeys are scoped to the relying-party ID.
3. Open DevTools, then **More tools → WebAuthn**, and tick **Enable virtual authenticator environment**.
4. Add an authenticator with protocol **ctap2**, transport **internal**, and both **Supports resident keys** and **Supports user verification** ticked. crewboard requires discoverable passkeys and user verification, and refuses anything else.
5. Choose **Create an account**, enter a display name such as `Example Person`, and choose **Create a passkey**. The new passkey appears in the WebAuthn panel and the board opens. After signing out, **Sign in with a passkey** uses it again.

To call the API without the board, open <http://localhost:8080/healthz> instead and, in the DevTools console, sign up, then check who is signed in:

```js
const post = (path, body) =>
  fetch(path, {
    method: 'POST',
    ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  }).then((response) => response.json());

const signUp = await post('/v1/auth/sign-up/options', { display_name: 'Example Person' });
const created = await navigator.credentials.create({
  publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(signUp.public_key),
});
await post('/v1/auth/sign-up', {
  challenge_id: signUp.challenge_id,
  credential: created.toJSON(),
});
await fetch('/v1/me').then((response) => response.json());
```

The new passkey appears in the WebAuthn panel. To sign in again later, for example in a new window:

```js
const signIn = await post('/v1/auth/sign-in/options');
const assertion = await navigator.credentials.get({
  publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(signIn.public_key),
});
await post('/v1/auth/sign-in', {
  challenge_id: signIn.challenge_id,
  credential: assertion.toJSON(),
});
```

Sign-up and sign-in set the `__Host-crewboard_session` cookie, which Chrome accepts on `http://localhost`. Other writes also need an `Idempotency-Key` header and a `Crewboard-Org-Id` header naming one of the organizations `GET /v1/me` lists.

## Pick an issue

- Work starts from an issue. Pick an open issue that nobody is assigned to, preferably in the current milestone, and that is not blocked by another open issue.
- Comment on the issue to say you are taking it, so nobody else starts the same work.
- Each issue has acceptance criteria. Your pull request is done when it meets every one of them.
- To propose something new, open a feature request first and wait for agreement before writing code. A change that would break an [architecture rule](docs/engineering-standards.md#architecture-rules) or contradict an accepted decision record is discussed in an issue first.

## Branches

One issue per branch, named `t-<issue number>-<short-slug>`, for example `t-12-worker-skeleton`.

## Commits

Commits follow [Conventional Commits](https://www.conventionalcommits.org/): `<type>(<scope>): <description>`, for example `feat(domain): reject dependency edges that create cycles`.

- **Types:** `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `build`, `ci`, `chore`, `revert`, `style`.
- **Scope** is optional: lowercase letters, digits and hyphens, usually the package, such as `domain` or `server`.
- The first line is at most 72 characters and does not end with a full stop.
- A blank line separates the first line from the body, and the body wraps at 72 characters. Links and trailers may be longer.
- Keep commits small, and make each one build and pass its tests.

The `commit-msg` hook checks all of these rules except the last.

## Sign off your commits (DCO)

crewboard uses the [Developer Certificate of Origin](https://developercertificate.org/) instead of a contributor licence agreement ([ADR 0006](docs/adr/0006-licence.md)). By signing off a commit, you certify that you wrote it, or otherwise have the right to submit it under the project's licence, Apache-2.0.

Sign off each commit with `-s`:

```bash
git commit -s -m "fix(domain): reject self-dependency"
```

This adds a `Signed-off-by: Your Name <your email>` line that must match the commit's author. If you forgot, sign off every commit on your branch and force-push it:

```bash
git rebase --signoff main
git push --force-with-lease
```

## Pull requests

- Open the pull request against `main`. The template asks for what changed, the issue's acceptance criteria and the self-review checklist.
- Write `Closes #<issue number>` in the description.
- Every required check must pass: Verify, Mutation testing, DCO, Secrets scan and CodeQL.
- `main` keeps a linear history, and pull requests are merged by rebasing, so keep your branch's commits clean; they land on `main` as they are.
- Never commit secrets, `.env` files or real tokens; `.env.example` holds placeholders only. See the [security standards](docs/engineering-standards.md#security).

## Licence

By contributing, you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
