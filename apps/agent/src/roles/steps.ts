// A change in steps small enough for a small model, each the writing of one file: what a builder's
// plan and a QA run's corrections both are. The model says which files to write, then writes one per
// question; when each is asked for and written is this code's doing.
import { ok, type Result } from '@crewboard/kernel';
import { z } from 'zod';
import type { RunFailure } from '../limits.ts';
import { marked } from '../marked.ts';
import type { Workspace } from '../workspace.ts';
import { shownFile, withFiles, type TicketDeps } from './role.ts';

/** An existing file up to this size is written anew; in a larger one, passages are replaced. */
const maxRewrittenBytes = 4 * 1024;
const maxEdits = 10;
const maxStepLength = 1_000;
const maxSummaryLength = 2_000;

const contentSchema = z.object({ content: z.string() });
const editsSchema = z.object({
  edits: z
    .array(z.object({ find: z.string(), replace: z.string() }))
    .min(1)
    .max(maxEdits),
});

export const stepSchema = z.object({ path: z.string(), change: z.string() });

export interface Steps {
  readonly summary: string;
  readonly steps: readonly { readonly path: string; readonly change: string }[];
}

/** What is wrong with a summary the model gave; undefined if nothing. */
export function summaryProblem(summary: string): string | undefined {
  return summary.trim() === '' || summary.length > maxSummaryLength
    ? `"summary" must have 1 to ${String(maxSummaryLength)} characters.`
    : undefined;
}

/** What is wrong with the steps the model named, which its reply calls `field`. */
export async function stepsProblem(
  workspace: Workspace,
  field: string,
  steps: Steps['steps'],
): Promise<string | undefined> {
  for (const [at, { path, change }] of steps.entries()) {
    const where = `${field}.${String(at)}`;
    if (change.trim() === '' || change.length > maxStepLength) {
      return `"${where}.change" must have 1 to ${String(maxStepLength)} characters.`;
    }
    if (steps.findIndex((step) => step.path === path) !== at) {
      return `"${where}.path" is in an earlier step too. Make it one step.`;
    }
    const refusal = await workspace.refusalOf(path);
    if (refusal !== undefined) {
      return `"${where}.path" cannot be used: ${refusal}`;
    }
  }
  return undefined;
}

/** `text` with the edits made, one after the other, or what is wrong with one of them. */
export function applyEdits(
  text: string,
  edits: readonly { readonly find: string; readonly replace: string }[],
): { readonly text: string } | { readonly problem: string } {
  let edited = text;
  for (const [at, { find, replace }] of edits.entries()) {
    const which = `the "find" of edit ${String(at + 1)}`;
    const start = find === '' ? -1 : edited.indexOf(find);
    if (start === -1) {
      return { problem: `${which} is not in the file. Copy it exactly, spaces included.` };
    }
    if (edited.includes(find, start + 1)) {
      return { problem: `${which} is in the file more than once. Add the lines around it.` };
    }
    edited = edited.slice(0, start) + replace + edited.slice(start + find.length);
  }
  return edited === text ? { problem: 'the edits change nothing.' } : { text: edited };
}

function withLineEnd(text: string): string {
  return text.endsWith('\n') ? text : `${text}\n`;
}

/** The new text of the file that step `at` writes. */
async function writeFile(
  deps: TicketDeps,
  steps: Steps['steps'],
  at: number,
  path: string,
  read: readonly string[],
): Promise<Result<string, RunFailure>> {
  const { asker, workspace } = deps;
  const old = await workspace.read(path);
  const rewrite = old === undefined || Buffer.byteLength(old) <= maxRewrittenBytes;
  const plan = steps.map((step, index) => `${String(index + 1)}. ${step.path}: ${step.change}`);
  const how = rewrite
    ? 'Give the whole new text of the file. Reply {"content": "…"}.'
    : `Give the passages to change, at most ${String(maxEdits)}. Each "find" must be in the file exactly once, copied exactly, and "replace" takes its place. Reply {"edits": [{"find": "…", "replace": "…"}]}.`;
  const text = [
    deps.prompt,
    'This is your plan.',
    marked('plan', deps.markerId, plan.join('\n')),
    `Do step ${String(at + 1)} now, and nothing of the other steps. Its file ${old === undefined ? 'does not exist yet' : 'comes first below, as it is now'}. ${how}`,
  ].join('\n\n');
  // What earlier steps wrote comes before what was only read: this step may build on it.
  const earlier = steps.slice(0, at).map((step) => step.path);
  const names = [...new Set([...earlier, ...read])].filter((name) => name !== path);
  const own = old === undefined ? text : `${text}\n\n${shownFile(deps, path, old)}`;
  const question = {
    ...{ name: 'write_file', title: `Write file ${String(at + 1)} of ${String(steps.length)}` },
    text: (await withFiles(deps, own, names)).text,
  };
  if (rewrite) {
    const written = await asker.ask({
      ...{ ...question, schema: contentSchema },
      check: ({ content }) =>
        content.trim() === ''
          ? 'the file would be empty.'
          : withLineEnd(content) === old
            ? 'the file is the same as before.'
            : undefined,
    });
    return written.ok ? ok(withLineEnd(written.value.content)) : written;
  }
  const edited = await asker.ask({
    ...{ ...question, schema: editsSchema },
    check: ({ edits }) => {
      const result = applyEdits(old, edits);
      return 'problem' in result ? result.problem : undefined;
    },
  });
  if (!edited.ok) {
    return edited;
  }
  const result = applyEdits(old, edited.value.edits);
  return ok('text' in result ? result.text : old);
}

/** Has every step's file written, showing where it is, then says it is done and asks for a review. */
export async function writeSteps(
  deps: TicketDeps,
  { summary, steps }: Steps,
  read: readonly string[],
): Promise<Result<void, RunFailure>> {
  const showSteps = (done: number) =>
    deps.showPlan(
      steps.map(({ path, change }, at) => ({
        content: `${path}: ${change}`.slice(0, maxStepLength),
        status: at < done ? 'completed' : at === done ? 'in_progress' : 'pending',
      })),
    );
  for (const [at, step] of steps.entries()) {
    await showSteps(at);
    const text = await writeFile(deps, steps, at, step.path, read);
    if (!text.ok) {
      return text;
    }
    const written = await deps.workspace.write(step.path, text.value);
    if (!written.ok) {
      return written;
    }
    await deps.callTool('post_progress', {
      text: `Step ${String(at + 1)} of ${String(steps.length)}, ${step.path}: ${step.change}`,
    });
  }
  await showSteps(steps.length);
  await deps.say(summary);
  await deps.callTool('request_review', { summary });
  return ok(undefined);
}
