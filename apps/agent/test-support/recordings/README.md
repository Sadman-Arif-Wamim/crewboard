# Recordings for the fake model

Each file holds the requests that one run of the reference agent sends to its model, in order, and the reply the fake model gives to each. The fake refuses any other request and prints a short diff.

| File                 | Origin      | What it is for                                                                     |
| -------------------- | ----------- | ---------------------------------------------------------------------------------- |
| `brief.json`         | handwritten | Plans a brief, builds its ticket and corrects the build, also in the Compose stack |
| `many-files.json`    | handwritten | Finds, builds and checks a file in a project with more files than can be listed    |
| `misled.json`        | handwritten | A model that obeys a hostile project                                               |
| `plan-misled.json`   | handwritten | A planner that obeys a hostile project                                             |
| `plan-retries.json`  | handwritten | Plans that break the board's rules, then one that is fine                          |
| `plan-unusable.json` | handwritten | Three plans in a row that cannot be used, so none is proposed                      |
| `qa-breaks.json`     | handwritten | A check whose correction breaks the tests                                          |
| `qa-misled.json`     | handwritten | A check that obeys hostile work and approves it                                    |
| `qa-wrong.json`      | handwritten | A check that finds nothing wrong with wrong work                                   |
| `retries.json`       | handwritten | Replies that cannot be used, each followed by one that can                         |
| `unusable.json`      | handwritten | Three replies in a row that cannot be used, so the run fails                       |

**No reply here comes from a model.** A person made up every one of them, so these files show what the agent does with a reply, and say nothing about how well any model does the work. A file whose replies come from a model says `recorded` as its origin, with the model, its digest, the server's version and the date. A test checks that this table and the files agree.

## After you edit a prompt

The runner's integration test fails, and the fake prints what changed. If the change is what you meant, write the requests anew and read the difference in git before you commit it:

```sh
UPDATE_RECORDINGS=true pnpm exec vitest run --project integration apps/runner/src/reference-agent.int.test.ts
```

This changes only the requests. The replies stay as they are, so edit those by hand if the agent now asks for something else.

## Record a real run

`docs/local-models.md` has the steps. The recorder, `../fake-model/record.ts`, writes `recorded.json` here. Read it, give it a name that says what it shows, and add it to the table.
