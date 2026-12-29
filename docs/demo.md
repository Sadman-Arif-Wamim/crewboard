# Demo script

The demo on Windows with Docker Desktop: one paragraph becomes merged commits in a local repository. Every agent is the built-in simulated one, which plays [scripted sessions](adr/0040-telling-agents-their-stage-and-attempt): no model, API key or account is used. The end-to-end gate (`apps/web/e2e/real/gate.e2e.ts`) takes the same path in CI, with the brief below.

## What you need

- **Docker Desktop**, running, with Linux containers (its default) and Docker Engine 28 or later.
- **Chrome**, whose virtual authenticator stands in for a real passkey.
- A clone of the repository. Node.js and pnpm are not needed.

Run every command in **PowerShell**, from the root of the clone, in one window.

## 1. Start

```powershell
docker compose -f deploy/compose/compose.yaml --profile runner down --volumes
docker compose -f deploy/compose/compose.yaml up -d --build
docker compose -f deploy/compose/compose.yaml ps
```

The first command wipes an earlier run's data. The first build takes several minutes. Repeat the last command until `server` and `worker` show `(healthy)`.

Every port is published on `127.0.0.1` only. If one is already taken, such as 5432 by a Postgres of your own, copy `deploy/compose/.env.example` to `deploy/compose/.env` and change it there.

## 2. Sign up

1. Open <http://localhost:8080> in Chrome. Use `localhost`, not `127.0.0.1`: passkeys are tied to that name.
2. Press `F12`, open the **⋮** menu in DevTools, choose **More tools**, then **WebAuthn**, and tick **Enable virtual authenticator environment**.
3. Add an authenticator: protocol **ctap2**, transport **internal**, with **Supports resident keys** and **Supports user verification** ticked. Never use a real passkey.
4. Keep DevTools open. Choose **Create an account**, enter an invented name such as `Robin Example`, then **Create a passkey**.

## 3. Pair the runner

1. Open **Agents and runs** and copy the organization's ID from **Pair a runner**.
2. Start the runner with that ID in place of `<organization ID>`:

   ```powershell
   $env:CREWBOARD_RUNNER_ORG_ID = '<organization ID>'
   docker compose -f deploy/compose/compose.yaml --profile runner up -d runner
   docker compose -f deploy/compose/compose.yaml --profile runner logs runner | Select-String pairing_code | Select-Object -Last 1
   ```

3. The last command prints a line holding `"pairing_code"`. If it prints nothing, wait a few seconds and run it again.
4. On **Agents and runs**, choose **Approve** beside `runner-1`, type the code and choose **Approve runner**.

## 4. From brief to merged commits

1. On the board, choose **Create project**, name it `Demo greeter` and start from **Node.js starter**.
2. When the repository is ready, choose **New brief**. Use the title `Greet people properly` and this text, whose last line tells the simulated planner which script to play:

   <!-- demo-brief -->

   ```text
   Our starter can only greet. Add a way to say goodbye and to tidy up how a name is written, combine them into one conversation, make it a command people can run, and document that command.

   script: demo-plan
   ```

3. Open the plan: five tickets, with what each waits for. Choose **Approve plan**, then **See the tickets on the board**.
4. Watch the cards move. Each has its ticket's key, such as `DG-1`. **Format people’s names** fails its tests on the first attempt and passes on the retry: open the ticket, then its build run, to see both attempts and the trace link.
5. As each ticket reaches review, open it, read the diff and choose **Approve**. crewboard merges it, and the tickets that waited for it start.
6. When every ticket is **Done**, open one to see its history. Its run's traces are in Jaeger, at <http://localhost:16686>.

## Stop

Stop everything and keep the data:

```powershell
docker compose -f deploy/compose/compose.yaml --profile runner down
```

To continue later, run `up -d` as in step 1, without the `down` before it, and the `up -d runner` command from step 3 with the same ID. The runner stays paired.

## Clean up

Delete the containers, all data and the images built from your clone:

```powershell
docker compose -f deploy/compose/compose.yaml --profile runner down --volumes --rmi local --remove-orphans
Remove-Item Env:CREWBOARD_RUNNER_ORG_ID -ErrorAction SilentlyContinue
```

Remove the virtual authenticator in Chrome's **WebAuthn** panel. To run the demo again, start from step 1.
