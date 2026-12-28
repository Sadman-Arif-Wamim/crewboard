# 47. A reference agent, and plain settings for engines

- Status: Accepted
- Date: 2026-12-23
- Amends: [ADR 0043](0043-engines-and-agent-profiles.md), [ADR 0046](0046-runner-secrets-and-redaction.md)
- Amended by: [ADR 0048](0048-planner-and-qa-with-small-models.md), the agent plans and checks too, and the stack has an Ollama of its own
- Amended by: [ADR 0049](0049-run-limits-and-usage.md), the agent keeps inside the limits its runner tells it, and reports its tokens
- Amended by: [ADR 0056](0056-finding-files-in-a-large-project.md), in a project with more files than it can list, the model picks folders first

## Context

crewboard runs any agent that speaks ACP, but the only one it shipped was a simulation. Someone without an account at a vendor of coding agents could not see it build anything.

A model small enough for a person's own machine is a poor match for the usual agent loop, in which the model picks its next tool and carries a long conversation. It loses the thread, invents tools and answers in the wrong shape. It is also easier to mislead, and what it reads in a repository is not to be trusted.

Such an agent also needs to be told its model's name and address. Every variable an engine got counted as a key (ADR 0046), so an address that a project also mentions would have been redacted, and a change that holds it refused.

## Decision

**An agent of our own, `apps/agent`, written for small models.** Its code decides what happens next, and the model only answers questions. Version 0.1 fills the builder's role; a job of another role fails at once and says so.

| Question             | The reply                                | What the code does with it                                       |
| -------------------- | ---------------------------------------- | ---------------------------------------------------------------- |
| Which files to read? | Names from the list it was shown         | Reads them, as many as fit                                       |
| What is the plan?    | A summary, and up to 8 steps of one file | Checks every path, and shows the plan                            |
| Write this file      | The whole text, or passages to replace   | Writes it, then asks for the next. Replaces only unique passages |

It then posts its progress and requests a review. Those are the only tools of the board it calls, every released builder contract gives them, and the code calls them and not the model.

**Replies are held to a JSON schema.** The model's server is asked to enforce it, and the agent checks the reply again. A reply that cannot be used is asked for again with what was wrong, up to 3 times, and then the run fails with that reason. A run also ends at 40 questions, 256 KiB written or 50 minutes, and when the model's server sends nothing for 8 minutes. A question never holds more than the model's context has room for, counted at 3 bytes a token, with 4,096 tokens kept for the reply. A file over 16 KiB is named but neither read nor changed.

**What is read gives the model no new ability.** A hostile file may mislead it, and then its replies are still only file names and file text. File names, file text and the plan stand between tags with a random ID, as the ticket does. The agent has no way to run a command. It reads only files it listed, and writes only paths inside the project, outside `.git`; the runner checks both again (ADR 0044). A misled model can still write a bad change, which is what the tests, the QA stage and the review are for.

**It lists file names itself.** ACP has no way to list a folder. One module reads folders' entries, never a file's content: it follows no links, skips `.git` and `node_modules`, and stops at 400 names or 12 KiB of them. A lint rule keeps file access and child processes out of the rest.

**Two ways to talk to a model, with no new dependency.** Ollama's own API, because only there can a request set the size of the context, and the OpenAI-compatible one that many servers offer. Both use Node's `http` and `https`, which honour the gateway's proxy variables. A redirect is not followed. Over https the connection is a tunnel through the gateway, and the agent checks the certificate; a private authority's is trusted by naming its file in `NODE_EXTRA_CA_CERTS`.

**Engines get plain settings, `set_env`.** An object of names and values in the operator's file:

```json
{
  "name": "reference",
  "command": ["node", "/opt/crewboard-agent/apps/agent/src/main.ts"],
  "set_env": {
    "MODEL_PROVIDER": "ollama",
    "MODEL_URL": "http://ollama:11434",
    "MODEL_NAME": "qwen2.5-coder:7b"
  },
  "allow_hosts": ["ollama:11434"]
}
```

The runner neither sends nor logs them, and does not redact them. It refuses a name that is also in `pass_env`, the runner's own `CREWBOARD_` names, a value shaped like a well-known key, and an address with a password in it, and says where and never what. The agent's variables have no `CREWBOARD_` prefix, because no engine gets those. Since the values are not redacted, the agent itself never says them: its errors give an HTTP status or an error code, not the server's words.

**The program is in the sandbox's image,** in a folder of its own with only its own packages. The runner's image does not have it.

**A retried build is told why the last one failed.** The next attempt starts from the ticket's base commit and knew nothing of the last one. Its report now holds the failure, such as the test output, after anything a review or the QA stage said. It is cut to what the report may hold, and is untrusted text like the rest.

## What the tests show, and what they do not

The fake model plays a recording and refuses any request that differs from it. **Every reply in it was written by hand.** So the tests show that the agent does the right thing with good, bad and hostile replies, in a runner, behind the gateway and in the Compose stack. They show nothing about how well a model does the work.

`qwen2.5-coder:7b` is the documented default: 4.7 GB, Apache-2.0, with a context of 32K tokens. **crewboard has not been tried with it, or with any other model, yet.** It is a setting, never built in.

## Consequences

- A step writes one file. The agent cannot delete or rename a file, since ACP cannot either.
- In a project with more than 400 files the model sees only those nearest the top, and is told so.
- Editing a prompt means writing the recordings' requests anew. The fake prints what changed.
- An operator who puts a key of an unknown shape in `set_env` gets no redaction. The documentation sends keys to the secrets file.
- An older Ollama may not know the setting that refuses a prompt that is too long, and cut it instead. So the agent also fails a run whose prompt took more of the context than was left for it.

## Alternatives

- **Letting the model call tools.** It is how larger models work best. A small one would need the most help just where a mistake costs the most.
- **An existing open agent.** Each brings its own tools, which run commands, and its own way of prompting; the sandbox would be all that holds it.
- **A vendor's client library.** Two requests do not need one, and each would be another package next to the project's files.
- **Marking single variables of `pass_env` as plain.** The values would still be kept apart from the engine they belong to, in the runner's environment or among its secrets.
- **Listing files through an extension of ACP.** Only crewboard's runner would offer it, and the agent would no longer work with other clients.
