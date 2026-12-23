# 46. Engines' secrets, and keeping them on the runner

- Status: Accepted
- Date: 2026-12-22
- Amends: [ADR 0043](0043-engines-and-agent-profiles.md), [ADR 0045](0045-agent-sandbox.md)
- Amended by: [ADR 0047](0047-reference-agent-and-plain-settings.md), which gives plain settings a place of their own, `set_env`, where they are not redacted

## Context

A real agent needs a key for its model. The operator could only put it in the runner's environment, where every tool that lists a container's settings shows it.

The agent holds the key, so it may repeat it: in a message, in an error, in a file it writes. The runner took the values it knew out of progress and results. It did not look for their encodings, it never saw what the agent sent to the board's tools, and it pushed whatever the agent had written. What reaches the server is stored, shown to members, kept in backups, and for a pushed branch kept in history for good.

## Decision

**A secrets file, readable only by the runner's user.** `CREWBOARD_RUNNER_SECRETS_FILE` names a JSON object of variable names to values. The runner refuses to start if others can read the file or another user owns it, as with its credential. An engine gets the secrets its `pass_env` names; no other engine gets them, and neither do tests. A name also set in the runner's environment is refused, so it is never unclear which value is used. So is a value shorter than 8 characters: removing it from text would remove ordinary words too. What the runner says about a bad file gives an entry's position, never its text.

**Everything an engine's words pass through is redacted.** The run's token, the values of the engine's variables and the longer parts of its command are found as they are, JSON-escaped, URL-encoded, and in base64 wherever they stand in the encoded text. Texts shaped like well-known keys, bearer tokens and private key blocks are removed even when the runner was never told of them. Text that arrives in pieces is held back while its end could still be the start of a secret.

| Way to the server                       | Redacted by                                                      |
| --------------------------------------- | ---------------------------------------------------------------- |
| Messages, thoughts, plans, tool calls   | The runner, before progress is recorded                          |
| Calls of the board's tools              | The gateway, which reads each message whole before it is sent on |
| A failed run's message, the test output | The runner, before the text is cut to length                     |
| The run's branch                        | Not redacted: a change that holds an engine's key is not pushed  |

**The gateway reads messages to the board's tools.** It takes at most what the server takes, removes secrets from every text in the JSON and from every header but `Authorization`, and refuses a message it cannot read: compressed, or not JSON. A configured engine that runs without a sandbox gets a gateway on `127.0.0.1` for this alone. The simulated agent without a sandbox does not: it holds no key.

**A change that holds an engine's key fails the run,** with the reason `secret_in_change`. The runner searches everything the run's commits add, new file names included, before it pushes. It looks for the values of the engine's variables in the same encodings, and not for patterns, since a project may well hold made-up keys in its tests. The message names the file and never the key; the runner's log also names the variable. Another attempt may do better, so the stage's retry policy applies. A change too large to search is not pushed either, and fails as `branch_too_large`.

**A failed run may quote its engine's error output, if it ran in the sandbox.** ADR 0043 kept that output in the runner's log, because it could describe the operator's machine. In the sandbox there is nothing of the machine to describe. The last 500 characters go into the run's message, redacted. Without a sandbox the output stays in the log.

**A test proves it in CI.** An engine in the sandbox prints a made-up key in a message, a tool call, a call of the board's tools, its error output and its project's test output. The test then searches a dump of every database, every service's log, the runs' traces and the API's answers. Beside the key the engine prints a harmless marker, and each search must find that.

## What this does not stop

- **An agent that means to leak its key.** It can write it backwards, or send it to an address its engine may reach. Give it a key that can be revoked and has a spending limit.
- **A key in an encoding not listed here,** such as hexadecimal, or base64 broken into lines.
- **A key in a place the runner does not read,** such as the operator's own model provider's logs.
- **Another process of the runner's user** reading the secrets file. The sandbox cannot see it.

## Consequences

- Every variable in `pass_env` counts as a key. A plain setting of 8 characters or more that a project might also write, such as an address, will be redacted, and a change that adds it will be refused. Set those in the sandbox's image instead.
- An ordinary text shaped like a key is shown as `[redacted]`.
- A message to the board's tools is no longer streamed. They are small.
- The server is upgraded before the runners: an older one does not know `secret_in_change`.

## Alternatives

- **Redacting on the server.** The key would already have left the runner, and the server would have to be told what to look for.
- **Redacting the change instead of refusing it.** The runner would commit something neither the agent wrote nor the tests ran on.
- **Searching the change for patterns too.** It would fail honest work on projects that test with made-up keys.
- **Compose or Docker secrets.** Compose mounts them as files with the owner and mode of the file on the host, which Docker Desktop for Windows cannot show as private.
