# Recordings for the fake model

Each file holds the requests that one run of the reference agent sends to its model, in order, and the reply the fake model gives to each. The fake refuses any other request and prints a short diff.

| File            | Origin      | What it is for                                               |
| --------------- | ----------- | ------------------------------------------------------------ |
| `farewell.json` | handwritten | Builds the demo's farewell ticket, also in the Compose stack |
| `misled.json`   | handwritten | A model that obeys a hostile project                         |
| `retries.json`  | handwritten | Replies that cannot be used, each followed by one that can   |
| `unusable.json` | handwritten | Three replies in a row that cannot be used, so the run fails |

**No reply here comes from a model.** A person made up every one of them, so these files show what the agent does with a reply, and say nothing about how well any model does the work. A file whose replies come from a model says `recorded` as its origin, with the model, its digest, the server's version and the date. A test checks that this table and the files agree.

## After you edit a prompt

The runner's integration test fails, and the fake prints what changed. If the change is what you meant, write the requests anew and read the difference in git before you commit it:

```sh
UPDATE_RECORDINGS=true pnpm exec vitest run --project integration apps/runner/src/reference-agent.int.test.ts
```

This changes only the requests. The replies stay as they are, so edit those by hand if the agent now asks for something else.
