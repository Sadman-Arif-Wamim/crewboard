// The builder (ADR 0047): makes a ticket's change in steps small enough for a small model. The
// model names the files it wants to read, plans which files to write, then writes one file per
// question. What happens in between is this code's doing and never the model's: a reply can name
// files and give text for them, and nothing else.
import type { Result } from '@crewboard/kernel';
import { z } from 'zod';
import type { RunFailure } from '../limits.ts';
import { chooseFiles, withFiles, type TicketDeps } from './role.ts';
import { stepSchema, stepsProblem, summaryProblem, writeSteps } from './steps.ts';

export async function runBuilder(deps: TicketDeps): Promise<Result<void, RunFailure>> {
  const { asker, workspace, limits } = deps;
  const chosen = await chooseFiles(deps, 'to make the change');
  if (!chosen.ok) {
    return chosen;
  }
  const read = chosen.value;
  const text = [
    deps.prompt,
    `Plan the change. Each step writes one file, new or existing, and no two steps write the same one; at most ${String(limits.steps)} steps. Files cannot be deleted or renamed. Say in "change" what the step does to the file, and in "summary" what the whole change does, in a sentence or two. Reply {"summary": "…", "steps": [{"path": "…", "change": "…"}]}.`,
    read.length === 0 ? 'No file was read.' : 'These are the files you asked to read.',
  ].join('\n\n');
  const planned = await asker.ask({
    ...{ name: 'plan_steps', title: 'Plan the change' },
    schema: z.object({ summary: z.string(), steps: z.array(stepSchema).min(1).max(limits.steps) }),
    text: (await withFiles(deps, text, read)).text,
    check: async ({ summary, steps }) =>
      summaryProblem(summary) ?? (await stepsProblem(workspace, 'steps', steps)),
  });
  return planned.ok ? writeSteps(deps, planned.value, read) : planned;
}
