# 55. Telling agents about a project

- Status: Accepted
- Date: 2026-12-27
- Amends: [ADR 0031](0031-mcp-server-for-agents.md), [ADR 0044](0044-role-contracts-and-agent-conformance.md), [ADR 0045](0045-agent-sandbox.md)

## Context

An agent starts in a checkout it has never seen, and spends its first steps finding out what is there. It cannot see which command crewboard runs as tests. People have a similar gap: a project without a pipeline file gets `npm test`, whatever it is written in, and they learn that when the first ticket fails.

Everything there is to tell comes from the repository. It is untrusted, and may be large.

## Decision

**crewboard keeps one summary per project,** of one commit of `main`: the folders with their number of files, the languages, the test command the files speak for, the pipeline's own test commands, and the start of the README. The worker makes it with git alone. It checks nothing out and runs nothing of the project's.

**It is made again after each change of `main`.** `repository.ready` and `ticket.merged` signal one workflow per project. An event that arrives while the workflow runs makes it look once more, so a merge that lands after it has read `main` is not lost. The summary can be made again from the repository at any time, so making it is no event.

**An older summary never replaces a newer one.** The worker reads which summary is stored, then `main`, and replaces only the one it saw. If another one is there by then, it starts again.

**An hourly sweep repairs what failed.** The database tells it which projects have no summary, one in an older format, or one of another commit than their last merge. It runs git for those only, one project at a time. A release that changes what a summary holds raises its format, and the sweep makes every summary again. Until then a project in the old format has none.

**Each part has a limit,** and the whole is at most 16 KiB:

| Part     | Limit                                                                                      |
| -------- | ------------------------------------------------------------------------------------------ |
| Folders  | 200 in 8 KiB, 12 levels deep, the 50 largest of each folder. It says how many are left out |
| README   | The first 4 KiB, cut between characters. Not read above 1 MiB                              |
| Pipeline | 4 test commands in 1 KiB                                                                   |
| Listing  | 500,000 files, then the summary says that it is partial. Each git command has 2 minutes    |

Folders are chosen level by level, and parents take turns, so one folder with thousands of subfolders leaves room for the others. Folders that hold only one more, such as `src/main/java`, are shown as one.

**Untrusted text stays marked.** A folder whose name holds a line break, a control character or bytes that are not UTF-8 is counted and never named. Links are not followed. The README loses what a person does not see where it is shown: control and text-direction marks, hidden characters such as tag letters, and HTML comments. A model reads all of those, so they are a way to give agents instructions that no reviewer notices. The file in the run's folder still has them.

**The test command is one of ours.** The files at the top of the project choose from a fixed list, such as `pnpm test` or `cargo test`. No text of a script is passed on, and .NET's solution and project files are told by their ending alone, such as `*.csproj`. It is a hint: the pipeline decides what runs.

**Agents get it through a tool,** `get_project_summary`, which takes no arguments: it answers for the run's own project. crewboard's own words are fields. Everything from the repository is one string between `<project-ID>` tags, with a new random ID in each answer. The answer names its commit, and says whether the run started from it. Version 2 of the planner's, the builder's and the QA role's contracts gives them the tool and says how to read it.

**Members see it as advice.** `GET /v1/orgs/{org_id}/projects/{project_id}/summary` also compares the commands:

| `main` has                                     | The project page                                      |
| ---------------------------------------------- | ----------------------------------------------------- |
| No pipeline file, and another command is found | Shows a whole `.crewboard/pipeline.json` to add       |
| No pipeline file, and no command is found      | Says that `npm test` will fail                        |
| A pipeline file with another command           | Only says that they differ, and that the file decides |
| A pipeline file that breaks the rules          | Says so                                               |

The file to add has a `setup_command` when the project has a JavaScript lockfile, since `npm ci` is only the default without a pipeline file.

**Agents get no history for now.** The commits crewboard makes name a ticket by its ID, which tells an agent nothing. Showing history can be decided again once they name its key and title.

## Reading a large repository

A first try took 20 seconds for 250,000 files. Our own test repository was the cause: its objects were loose, and `git ls-tree -r -l` then opens a file for each lookup. That is as slow with 46 loose objects as with 3,000.

| 250,000 files                            | Loose objects | Packed |
| ---------------------------------------- | ------------- | ------ |
| `git ls-tree -r -l -z` alone             | 25 s          | 0.8 s  |
| The whole summary, that command included | not measured  | 0.7 s  |

An import arrives packed. Our own part takes about half a second of processor time. It is handed one piece of git's output at a time, and the worker's other work gets a turn after each: the longest it waited was 16 ms.

## Upgrading

1. The migrations.
2. The worker and the server, together. `tool_call.decided` has a version 3, and an older worker stops delivering an organization's events at the first one it meets.
3. Runners and sandbox images, at any time. The instructions come with each claim, and an older runner passes calls to the new tool on without looking at them.

Going back to an older server fails the jobs that were claimed with version 2 of a contract. Let running jobs end first.

**When the summary's format is raised,** the worker and the server may be of different releases for a while. Neither takes a summary of the other's format for its own:

| Who                      | What it does                                                                                                           |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| An older server          | Treats a newer summary as none, without an error. Agents get `status: "none"`, and the project page shows no advice    |
| An older worker          | Leaves a newer summary alone, and does not update it                                                                   |
| A newer server or worker | Treats an older summary as none. The worker’s sweep makes them all again when it starts, one project at a time         |
| Both, after going back   | Every project that has a newer summary has none until the newer release is back. Agents and pipelines work without one |

Format 2 came with the test commands of .NET and PHP.

## Consequences

- For a moment after a merge, the summary describes the commit before.
- A project with many files in few folders is told well; one with thousands of equal folders is only counted.
- A command found by its files may still not be in the runners' sandbox image. The page says so.
- With several solutions or projects at the top, `dotnet test` asks which one is meant. The pipeline file must then name it.
- `php vendor/bin/phpunit` needs the project's packages. The file that the page shows has a `setup_command` for JavaScript lockfiles only, so for PHP a person adds `composer install`.
- Loose objects make a summary slow, not wrong: past 2 minutes the try fails, and the last summary stays.

## Alternatives

- **Making it when an agent asks.** Each run would wait for git, and the server would read repositories for every call.
- **Putting it into the prompt.** Every run would pay for it, and an agent that knows the project could not skip it.
- **Showing the text of the test script.** It is text from strangers that reads like a command.
- **Changing the pipeline to the command found.** A guess would then decide what counts as tested.
- **Running git on every project each hour.** The database already knows where `main` should be.
