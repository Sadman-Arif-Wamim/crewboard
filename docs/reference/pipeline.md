# Pipeline file

A pipeline is the list of stages every ticket in a project goes through, in order. A target repository describes its own in `.crewboard/pipeline.json`. Without that file, the project uses the [default pipeline](#the-default-pipeline).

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
| `timeout_minutes` | yes      | How long the stage may take: a whole number from 1 to 43200 (30 days).                         |

Each kind adds its own:

- **`agent`**: an agent works on the ticket. It needs a `retry` policy, and may have a `test_command`. When it has one, the stage passes only if the command succeeds.
- **`human`**: a person decides. It has no `retry`: a person's decision is not tried again, and its timeout is the deadline for it.
- **`merge`**: the ticket's work is merged. It needs a `retry` policy.

A field the file does not know, such as a misspelt `timeout`, is a problem, not ignored.

### `retry`

How a failed attempt is tried again. Each wait is `backoff_coefficient` times the one before, and never longer than `max_interval_seconds`.

| Field                      | What it is                                                     |
| -------------------------- | -------------------------------------------------------------- |
| `max_attempts`             | Attempts in all, the first included: 1 to 10.                  |
| `initial_interval_seconds` | The first wait, in whole seconds: 1 to 3600.                   |
| `backoff_coefficient`      | 1 to 10. A coefficient of 1 waits the same time on each retry. |
| `max_interval_seconds`     | The longest wait: 1 to 86400, and at least the first wait.     |

### `test_command`

The program to run and its arguments, as a list: `["npm", "test"]`, not `"npm test"`. It runs without a shell, so quotes, pipes and `&&` mean nothing special. To run several commands, put them in a script in the repository and run that.

## Rules between stages

- A pipeline has at least one stage.
- No two stages have the same name.
- A pipeline has at most one `merge` stage, and it is the last stage.
- A `merge` stage needs a `human` stage somewhere before it. People decide what is merged (architecture rule 10), so a pipeline cannot let agents merge their own work.

## Limits

| What                          | Limit                                       |
| ----------------------------- | ------------------------------------------- |
| The file                      | 64 KiB, refused before it is read as JSON   |
| Stages                        | 20                                          |
| Arguments in a `test_command` | 1 to 32                                     |
| Each argument                 | 1 to 1024 characters, with no NUL character |
| `timeout_minutes`             | 1 to 43200                                  |
| `retry` fields                | as in the [`retry` table](#retry)           |

## Problems

When the file breaks any rule, crewboard reports every problem, not only the first. Each has a path to where it is, such as `stages[1].retry.max_attempts`, and a message. A problem with the whole file, such as text that is not JSON, has an empty path.

## The default pipeline

An agent builds the change and runs the tests, another agent checks the result, a person reviews it for up to a week, and then it is merged:

<<< ../../packages/pipeline-spec/src/default-pipeline.json
