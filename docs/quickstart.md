# Quickstart

Run crewboard on your machine, then create an account and sign in with a throwaway passkey. This takes about ten minutes, most of it downloading container images and building crewboard's own.

## What you need

- **Docker** with Docker Compose. It runs crewboard and every service it depends on.
- **Chrome**, whose virtual authenticator stands in for a real passkey.
- A clone of the repository.

## 1. Start crewboard

From the root of the clone:

```bash
docker compose -f deploy/compose/compose.yaml up -d
COMPOSE_FILE=deploy/compose/compose.yaml sh deploy/compose/wait-healthy.sh
```

The stack needs no configuration. It builds the crewboard server and worker from the clone, starts Postgres, Temporal, S3-compatible object storage and Jaeger, creates the database schema, then starts the server and the worker. Every port is bound to `127.0.0.1`. `wait-healthy.sh` returns once every service reports healthy.

Every default credential in the stack is a placeholder for local development. Never reuse them on a server that others can reach.

The server serves the board on <http://localhost:8080>, and <http://localhost:8080/readyz> reports that it reaches its database. The worker's health check is <http://127.0.0.1:8081/healthz>.

## 2. Sign in with a virtual passkey

crewboard signs people in with passkeys only ([ADR 0020](adr/0020-passkeys-for-sign-in)). Use Chrome's virtual authenticator, never a real account, device or biometric: its keys are throwaway and disappear when you remove it.

1. Open <http://localhost:8080> in Chrome. Use `localhost`, not `127.0.0.1`: passkeys are scoped to the relying-party ID, which the stack sets to `localhost`.
2. Open DevTools, then **More tools → WebAuthn**, and tick **Enable virtual authenticator environment**.
3. Add an authenticator with protocol **ctap2**, transport **internal**, and both **Supports resident keys** and **Supports user verification** ticked.
4. Choose **Create an account**, enter a display name such as `Example Person`, and choose **Create a passkey**. The new passkey appears in the WebAuthn panel and the empty board opens.
5. After signing out, **Sign in with a passkey** uses the same virtual passkey again.

## Bring a repository, and take it away

To work on code you already have, make a git bundle of it:

```bash
git bundle create project.bundle HEAD main
```

Choose **Create project**, then **Import a repository**, and upload the file on the project's page. The branch `HEAD` is on becomes the project's `main`, with its history. Submodules and Git LFS files are not downloaded.

Runners install the project's dependencies, once their operator lists the registries they may download from, as `deploy/compose/README.md` describes. A project with a `package-lock.json` is set up with `npm ci`. For another command, name a [`setup_command`](reference/pipeline#setup-command) in the project's pipeline file.

A public repository can also come straight from its `https` address, from hosts you allow. List them in `deploy/compose/.env`, then start the stack again:

```bash
CREWBOARD_IMPORT_ALLOWED_HOSTS=git.example.com
```

The project's page then has a field for the address. The list is empty by default, which turns this off ([ADR 0053](adr/0053-importing-from-a-url)).

**Download main as a git bundle** on the project's page gives it back, and `git clone <file>` opens it. A run's page offers the run's own branch the same way.

## Stop

```bash
docker compose -f deploy/compose/compose.yaml down            # keeps the data
docker compose -f deploy/compose/compose.yaml down --volumes  # wipes it
```

## Work on crewboard

To change crewboard, you also need **Node.js 26** (the exact major version is in `.nvmrc`; `nvm use` or `fnm use` picks it up) and **pnpm 10.34.9**, the version in the `packageManager` field of `package.json`: `npm install --global pnpm@10.34.9`. Then run `pnpm install`.

The stack's server and worker run the code as it was when they were built: `docker compose -f deploy/compose/compose.yaml up -d --build` rebuilds them. For hot reload, stop them and run them from source instead, with the board on Vite's dev server at <http://localhost:5173>:

```bash
docker compose -f deploy/compose/compose.yaml stop server worker
cp apps/server/.env.example apps/server/.env
node apps/server/src/capability-key-cli.ts   # prints a new signing key
pnpm dev
```

Before `pnpm dev`, put the printed key in `apps/server/.env` as `CREWBOARD_CAPABILITY_PRIVATE_KEY`: the server refuses to start with the example file's placeholder.

## Next steps

`CONTRIBUTING.md` in the repository covers the checks to run, the commit rules and how to call the API without the board. `deploy/compose/README.md` describes each service in the stack.
