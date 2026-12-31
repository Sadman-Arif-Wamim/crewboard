# Use a local model

crewboard's reference agent can plan, build and check tickets with a model that runs on your own machine. [Ollama](https://ollama.com) runs the model. This costs nothing, needs no account, and sends no code anywhere.

**Nobody has tried this with a real model yet.** crewboard's tests use a fake one, whose replies were written by hand, so they show that the parts fit together and nothing about how well a model does the work. If you try it, the [smoke test](#run-the-smoke-test) tells you how far a model gets.

The steps are for PowerShell on Windows with Docker Desktop, run from the root of the clone. Start with the [quickstart](quickstart), so that the stack is up and you have an account.

## Before you start

- **Never use a cloud model.** Ollama also offers models that run on its own servers. Their names end in `:cloud`, or in `-cloud` after a tag, such as `gemma4:cloud`. With one, the project's code leaves your machine, and it may cost money. The steps below turn them off, so such a name fails. Never run `ollama signin`: no local model needs it.
- **The default model is `qwen2.5-coder:7b`**: a download of 4.7 GB under the Apache-2.0 licence. It needs at least that much free memory, on top of what the stack uses.
- **Pick one of two places for Ollama.** In Compose, nothing is installed on Windows, but the model runs on the processor alone, which is slow. Installed on Windows, it can use your graphics card.

## Ollama in Compose

1. Start it, and pull the model. Only pulling needs the internet:

   ```powershell
   $env:COMPOSE_FILE = 'deploy/compose/compose.yaml;deploy/compose/ollama/compose.yaml'
   $env:CREWBOARD_OLLAMA_HOST = 'ollama'
   docker compose --profile ollama up -d --wait ollama
   docker compose --profile ollama exec ollama ollama pull qwen2.5-coder:7b
   ```

2. Check that the model is there, and that the cloud is off:

   ```powershell
   docker compose --profile ollama exec ollama ollama list
   docker compose --profile ollama logs ollama | Select-String 'Ollama cloud disabled: true'
   ```

   The second command must print a line. If it prints none, stop here.

Ollama has no port on your machine. Only the stack's own services reach it, and an agent only through the runner. Models stay in the `ollama-models` volume.

Next, [start the runner](#start-the-runner).

## Ollama installed on Windows

1. Install Ollama from its [download page](https://ollama.com/download/windows). Don't sign in.
2. Turn its cloud off:

   ```powershell
   [Environment]::SetEnvironmentVariable('OLLAMA_NO_CLOUD', '1', 'User')
   ```

   Then quit Ollama from its icon in the taskbar, and start it again from the Start menu.

3. Check that the cloud is off, and pull the model:

   ```powershell
   Select-String -Path "$env:LOCALAPPDATA\Ollama\server.log" -Pattern 'Ollama cloud disabled' | Select-Object -Last 1
   ollama pull qwen2.5-coder:7b
   ollama list
   ```

   The first command must print a line that ends in `true`. If it does not, stop here.

4. Tell the stack where Ollama is:

   ```powershell
   $env:COMPOSE_FILE = 'deploy/compose/compose.yaml;deploy/compose/ollama/compose.yaml'
   $env:CREWBOARD_OLLAMA_HOST = 'host.docker.internal'
   ```

Leave Ollama on `127.0.0.1`, as it is after installing. Docker Desktop reaches it there. Don't set `OLLAMA_HOST` to `0.0.0.0`: Ollama asks for no password, so anyone on your network could then use it.

## Start the runner

Use the same PowerShell window: the two variables set above say which model the runner gets.

1. On the board's **Agents** page, copy the organization's ID, and start the runner with it:

   ```powershell
   $env:CREWBOARD_RUNNER_ORG_ID = 'example-organization-id'
   docker compose --profile runner up -d --build runner
   docker compose --profile runner logs runner
   ```

2. Approve the runner on the **Agents** page with the code from its log. A runner that was paired before needs no code.
3. Under **Engines for each role**, choose **Edit engines** and enter `reference` for the planner, the builder and QA. Save.
4. Create a project from the Node.js starter and submit a brief. Keep it small, such as "Add a way to say goodbye to a person by name".

You approve the plan and each change, as always. [ADR 0048](adr/0048-planner-and-qa-with-small-models) says what the QA role's check is worth with a small model, which is less than a person's review.

In a project with more than 400 files, the model first picks the folders to look in. A ticket or brief that names its files or folders makes that easier for a small model.

To use another model, pull it, change `MODEL_NAME` in `deploy/compose/ollama/engines.ollama.json` or `engines.host.docker.internal.json`, and run `docker compose --profile runner restart runner`. The other settings are in `deploy/compose/README.md`.

To stop, and to delete the models that Compose holds:

```powershell
docker compose --profile runner --profile ollama rm --stop --force runner sandbox ollama
docker volume rm crewboard_ollama-models
```

## How long a ticket can be

The model reads a ticket whole: its title, its description and its acceptance criteria. What they leave free is for the project's files, so a shorter ticket lets the model see more code. This is the most that fits, with nothing left for files:

| Context (`MODEL_CONTEXT_TOKENS`) | Ticket text        |
| -------------------------------- | ------------------ |
| 8,192 tokens                     | About 8,200 bytes  |
| 16,384 tokens, the default       | About 32,800 bytes |

- An English letter is one byte. Many other scripts take two or three bytes for each character.
- crewboard allows 10,000 characters of description and 10 criteria of 200. In English, such a ticket is about 12,300 bytes: it fits the default, and not 8,192 tokens.
- When tests or QA send the work back, their report needs room too. It can have up to 20,000 characters.

At 8,192 tokens, keep a ticket under 4,000 bytes, so that about half the room is left for files. When a ticket does not fit, the agent says so and the run fails. No part of the ticket is left out in silence.

## Run the smoke test

The smoke test takes one small brief from its plan to a merged change with your model, in a browser of its own, with an account made up for it. CI skips it, as does every other run that does not ask for it. It replaces the stack's runner, so start yours again afterwards.

You need Node.js and pnpm as the [quickstart](quickstart#work-on-crewboard) says, Git for Windows, and the test's browser. Do the steps for one of the two places above first, up to starting the runner. Then, in the same window:

```powershell
$env:Path += ";$env:ProgramFiles\Git\bin"
pnpm install
pnpm --filter "@crewboard/web" exec playwright install chromium
$env:CREWBOARD_MODEL_SMOKE = 'true'
pnpm --filter "@crewboard/web" run test:e2e:real local-model
```

It passes when the change is merged. It gives up when a ticket is blocked, when there is no plan after two hours, or when the tickets take over three. Then it prints every job, why the failed ones failed, and the last lines of the runner's log. A failure there may well be the model's: a small one may not manage even a small brief.

## Record a run

A recorded run replays a real model's replies in crewboard's tests, without the model. To record one, run the smoke test with one more setting:

```powershell
$env:CREWBOARD_MODEL_RECORD = 'true'
pnpm --filter "@crewboard/web" run test:e2e:real local-model
```

A recorder then stands between the agent and Ollama. It writes every question and reply to `apps/agent/test-support/recordings/recorded.json`, with the model, its digest, Ollama's version and the date. It refuses to start when that file is there already.

- **Read the file before you commit it.** It holds everything the model was shown and all it said. The smoke test's project is the public starter; don't record a project of your own.
- Give it a name that says what it shows, and add it to the table in `apps/agent/test-support/recordings/README.md`. A test fails until you do.
- Record a brief that needs one ticket, as the smoke test's does. Tickets that build at the same time mix their questions, and the replay expects one order.

Afterwards, clear the settings:

```powershell
Remove-Item Env:CREWBOARD_MODEL_SMOKE, Env:CREWBOARD_MODEL_RECORD, Env:COMPOSE_FILE, Env:CREWBOARD_OLLAMA_HOST -ErrorAction SilentlyContinue
```

## When something goes wrong

The board shows that a run failed, but not yet the agent's reason. This prints the last five:

```powershell
docker compose exec postgres psql --username postgres --dbname crewboard --command "SELECT stage, attempt, result->>'message' AS message FROM stage_jobs WHERE outcome = 'failed' ORDER BY completed_at DESC LIMIT 5"
```

| The message says                                              | What to do                                                                                                                                           |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| The model server answered 404                                 | The model is not pulled, or `MODEL_NAME` names another one. Compare it with `ollama list`                                                            |
| The model server could not be reached, or answered 502 or 403 | Check that Ollama runs, and that `CREWBOARD_OLLAMA_HOST` was set in the window that started the runner. The runner's log names an address it refused |
| The model server sent nothing for 480 seconds                 | The model is too slow here. Use Ollama on Windows with a graphics card, or a smaller model                                                           |
| A reply could not be used in 3 tries                          | The model did not manage the task. Try a smaller brief, or a larger model                                                                            |

If the smoke test cannot start `sh`, add Git's `bin` folder to the path as shown above.
