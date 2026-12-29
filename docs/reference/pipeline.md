# Pipeline file

A pipeline is the list of stages every ticket in a project goes through, in order. A target repository describes its own in `.crewboard/pipeline.json`. Without that file, the project uses the [default pipeline](#the-default-pipeline).

A ticket keeps the pipeline it started with. crewboard reads the file once, when the ticket's work starts, at the commit `main` then points to. A change to the file applies to tickets started after it is on `main`.

The file is JSON. crewboard reads it from the repository, which anyone with write access can change, so it is treated as untrusted input: it is checked against the rules and limits below before anything runs, and every problem is reported with where it is in the file.

## An example

```json
{
  "version": 1,
  "stages": [
    {
      "name": "build",
      "kind": "agent",
      "timeout_minutes": 60,
      "retry": {
        "max_attempts": 3,
        "initial_interval_seconds": 10,
        "backoff_coefficient": 2,
        "max_interval_seconds": 300
      },
      "test_command": ["node", "--test"]
    },
    { "name": "review", "kind": "human", "timeout_minutes": 2880 },
    {
      "name": "merge",
      "kind": "merge",
      "timeout_minutes": 30,
      "retry": {
        "max_attempts": 3,
        "initial_interval_seconds": 10,
        "backoff_coefficient": 2,
        "max_interval_seconds": 300
      }
    }
  ]
}
```

## Fields

| Field     | Required | What it is                         |
| --------- | -------- | ---------------------------------- |
| `version` | yes      | Always `1`.                        |
| `stages`  | yes      | The stages, in the order they run. |

Every stage has these fields:

| Field             | Required | What it is                                                                                     |
| ----------------- | -------- | ---------------------------------------------------------------------------------------------- |
| `name`            | yes      | 1 to 32 lowercase letters, digits and hyphens, starting with a letter. Unique in the pipeline. |
| `kind`            | yes      | `agent`, `human` or `merge`.                                                                   |
| `timeout_minutes` | yes      | How long the stage may take, as its kind says below: a whole number from 1 to 43200 (30 days). |

Each kind adds its own:

- **`agent`**: an agent works on the ticket. It needs a `retry` policy, and may have a `setup_command` and a `test_command`. When it has a `test_command`, the stage passes only if the command succeeds. Its timeout covers the agent's turn in one attempt, and nothing else: the wait for a runner, the setup and the tests have [ends of their own](#how-long-an-agent-stage-takes). An agent stage named `qa` [checks the work](#the-qa-stage) instead of building it.
- **`human`**: a person decides. It has no `retry`: a person's decision is not tried again, and its timeout is the deadline for it. When the deadline passes, the ticket is blocked.
- **`merge`**: the ticket's work is merged. It needs a `retry` policy. Its timeout covers one attempt, including the wait for other merges into the same repository. See [the merge stage](#the-merge-stage).

A field the file does not know, such as a misspelt `timeout`, is a problem, not ignored.

### `retry`

How a failed attempt is tried again. Each wait is `backoff_coefficient` times the one before, and never longer than `max_interval_seconds`.

| Field                      | What it is                                                     |
| -------------------------- | -------------------------------------------------------------- |
| `max_attempts`             | Attempts in all, the first included: 1 to 10.                  |
| `initial_interval_seconds` | The first wait, in whole seconds: 1 to 3600.                   |
| `backoff_coefficient`      | 1 to 10. A coefficient of 1 waits the same time on each retry. |
| `max_interval_seconds`     | The longest wait: 1 to 86400, and at least the first wait.     |

### `setup_command`

What makes the project ready to work on, such as `["npm", "ci"]`, written like a `test_command`. It runs in the runner's sandbox before the agent, and again from clean files before the tests ([ADR 0054](../adr/0054-installing-a-projects-dependencies)).

- It can download only from the addresses that the runner's operator lists. The agent and the tests cannot download at all.
- What it makes, such as `node_modules`, never becomes part of the change. Neither does a file that is put into a folder it made.
- It cannot use a registry that needs a login, and nothing it downloads is kept for the next run.
- If it fails, the attempt fails, and the run's page shows its output and the addresses it was refused.

Every agent stage needs its own. A project without a pipeline file that has a `package-lock.json` gets `npm ci`. Add the field only once every server, worker and runner runs a release that knows it: an older one refuses the file.

### `test_command`

The program to run and its arguments, as a list: `["npm", "test"]`, not `"npm test"`. It runs without a shell, so quotes, pipes and `&&` mean nothing special. To run several commands, put them in a script in the repository and run that.

crewboard also looks at the files at the top of `main` for the command they speak for, such as `make test` for a `Makefile` with a `test` target. That is a hint and never changes what runs. When a project has no pipeline file and the hint is not `npm test`, the project's page shows a whole file to add ([ADR 0055](../adr/0055-telling-agents-about-a-project)). The program must be in the runners' sandbox image.

### How long an agent stage takes

- **The agent** gets `timeout_minutes`, or its role's time limit if that is shorter. The role's limit is 60 minutes unless an admin changes it on the Agents page, so a longer timeout here needs a higher limit there too. An agent is also stopped at its role's limits for steps and output ([ADR 0049](../adr/0049-run-limits-and-usage)).
- **The setup** gets the runner's own timeout for it, 10 minutes each time unless its operator changes it.
- **The tests** get the runner's own timeout for them, on top.
- **The wait for a runner** does not count. A stage may wait seven days in all, over all its attempts. Then the ticket is blocked ([ADR 0050](../adr/0050-waiting-clocks-and-a-second-test-run)).

### The `qa` stage

An agent stage named `qa` checks what the stages before it built. It differs from other agent stages in two ways:

- It may pass without changing anything. Any other agent stage that changes nothing has failed.
- When its `test_command` fails or takes too long, the ticket goes back to the nearest agent stage before `qa` that builds, and that stage's agent is told what failed. The corrections are not kept: the build starts from the work that `qa` was given. This is not a retry. After three such returns in a row, the ticket is blocked.

When the agent of `qa` changed nothing, and an earlier stage's tests passed on the same commit, failed tests run once more from clean files before the ticket goes back. If they then pass, the stage passes, and the run's page shows both runs.

Give it a `test_command`. Its agent may correct what it finds, and without one nothing tests those corrections before a person reviews the work.

When a person asks for changes at a `human` stage, the ticket goes back the same way. If no stage before it builds, the ticket is blocked.

### The `merge` stage

crewboard merges exactly the commit the person approved into `main`, as one merge commit per ticket. The commit names the ticket by its key and title, such as `DEMO-12: Add a health endpoint`. The ticket is then done, and the tickets that wait for it can start.

- If the work conflicts with `main`, nothing on `main` changes. The ticket goes back to the nearest agent stage before that builds. That stage starts again from the current `main`, and its agent is told what conflicted. The new work needs a new approval.
- If an agent stage changed the work after the last approval, the ticket is blocked. Put the `human` stage after every stage that builds.
- If every attempt fails, the ticket is blocked.

## Rules between stages

- A pipeline has at least one stage.
- A pipeline has at least one `human` stage. A ticket is done only when a person has approved it (architecture rule 10).
- No two stages have the same name.
- A pipeline has at most one `merge` stage, and it is the last stage.
- A `merge` stage needs a `human` stage somewhere before it. People decide what is merged (architecture rule 10), so a pipeline cannot let agents merge their own work.

## Limits

| What                   | Limit                                       |
| ---------------------- | ------------------------------------------- |
| The file               | 64 KiB, refused before it is read as JSON   |
| Stages                 | 20                                          |
| Arguments in a command | 1 to 32                                     |
| Each argument          | 1 to 1024 characters, with no NUL character |
| `timeout_minutes`      | 1 to 43200                                  |
| `retry` fields         | as in the [`retry` table](#retry)           |

## Problems

When the file breaks any rule, crewboard reports every problem, not only the first. Each has a path to where it is, such as `stages[1].retry.max_attempts`, and a message. A problem with the whole file, such as text that is not JSON, has an empty path.

## The default pipeline

An agent builds the change and the tests run. Another agent checks the result, and the tests run again, since it may have corrected something. A person reviews it for up to a week, and then it is merged. With a `package-lock.json` in the project, both agent stages also get the `setup_command` `npm ci`:

<<< ../../packages/pipeline-spec/src/default-pipeline.json
