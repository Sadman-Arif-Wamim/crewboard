# Quickstart

Run crewboard on your machine, then create an account and sign in with a throwaway passkey. This takes about ten minutes, most of it downloading container images.

## What you need

- **Node.js 26.** The exact major version is in the repository's `.nvmrc`; `nvm use` or `fnm use` picks it up.
- **pnpm 10.34.9**, the version in the `packageManager` field of `package.json`: `npm install --global pnpm@10.34.9`.
- **Docker** with Docker Compose, for Postgres, Temporal and the other services.
- **Chrome**, whose virtual authenticator stands in for a real passkey.

## 1. Install

From a clone of the repository:

```bash
pnpm install
```

## 2. Start the services

The Compose stack runs Postgres, Temporal, S3-compatible object storage and Jaeger, each bound to `127.0.0.1`. It needs no configuration.

```bash
docker compose -f deploy/compose/compose.yaml up -d
COMPOSE_FILE=deploy/compose/compose.yaml sh deploy/compose/wait-healthy.sh
```

Every default credential in the stack is a placeholder for local development. Never reuse them on a server that others can reach.

## 3. Create the database schema

Migrations run as the Postgres superuser. The server itself connects as `crewboard_app`, which row-level security applies to.

```bash
CREWBOARD_MIGRATION_DATABASE_URL=postgres://postgres:dev-only-postgres-password@127.0.0.1:5432/crewboard \
  pnpm --filter @crewboard/db migrate
```

## 4. Run the server and the board

Copy the server's example settings, which hold only local placeholders, then start the server and the board in two terminals:

```bash
cp apps/server/.env.example apps/server/.env
pnpm --filter @crewboard/server dev
```

```bash
pnpm --filter @crewboard/web dev
```

The server listens on <http://localhost:8080>, and <http://localhost:8080/healthz> reports that it is up. The board is served on <http://localhost:5173> and passes API requests to the server.

## 5. Sign in with a virtual passkey

crewboard signs people in with passkeys only ([ADR 0020](adr/0020-passkeys-for-sign-in)). Use Chrome's virtual authenticator, never a real account, device or biometric: its keys are throwaway and disappear when you remove it.

1. Open <http://localhost:5173> in Chrome. Use `localhost`, not `127.0.0.1`: passkeys are scoped to the relying-party ID, which the example settings set to `localhost`.
2. Open DevTools, then **More tools → WebAuthn**, and tick **Enable virtual authenticator environment**.
3. Add an authenticator with protocol **ctap2**, transport **internal**, and both **Supports resident keys** and **Supports user verification** ticked.
4. Choose **Create an account**, enter a display name such as `Example Person`, and choose **Create a passkey**. The new passkey appears in the WebAuthn panel and the board opens.
5. After signing out, **Sign in with a passkey** uses the same virtual passkey again.

## Stop

```bash
docker compose -f deploy/compose/compose.yaml down            # keeps the data
docker compose -f deploy/compose/compose.yaml down --volumes  # wipes it
```

## Next steps

`CONTRIBUTING.md` in the repository covers the checks to run, the commit rules and how to call the API without the board. `deploy/compose/README.md` describes each service in the stack.
