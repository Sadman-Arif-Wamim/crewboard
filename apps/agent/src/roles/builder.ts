// The builder (ADR 0047): makes a ticket's change in steps small enough for a small model. The
// model names the files it wants to read, plans which files to write, then writes one file per
// question. What happens in between is this code's doing and never the model's: a reply can name
// files and give text for them, and nothing else.
import { ok, type Result } from '@crewboard/kernel';
import { z } from 'zod';
import type { Asker } from '../ask.ts';
import type { RunFailure, RunLimits } from '../limits.ts';
import { marked } from '../marked.ts';
import type { Workspace } from '../workspace.ts';

/** The board's tools the builder uses. Every released builder contract gives them. */
export const builderTools = ['post_progress', 'request_review'] as const;
export type BuilderTool = (typeof builderTools)[number];

const maxChosenFiles = 12;
/** An existing file up to this size is written anew; in a larger one, passages are replaced. */
const maxRewrittenBytes = 4 * 1024;
const maxEdits = 10;
const maxStepLength = 1_000;
const maxSummaryLength = 2_000;

export interface PlanEntry {
  readonly content: string;
  readonly status: 'pending' | 'in_progress' | 'completed';
}

export interface BuilderDeps {
  /** The job's prompt: the contract's instructions, then the ticket and any report. */
  readonly prompt: string;
  /** The random ID of this run's tags. */
  readonly markerId: string;
  readonly asker: Asker;
  readonly workspace: Workspace;
  readonly limits: RunLimits;
  readonly say: (text: string) => Promise<void>;
  readonly showPlan: (entries: readonly PlanEntry[]) => Promise<void>;
  /** Calls one of the board's tools. The run goes on if the board refuses. */
  readonly callTool: (tool: BuilderTool, args: Readonly<Record<string, string>>) => Promise<void>;
}

const filesSchema = z.object({ files: z.array(z.string()).max(maxChosenFiles) });
const contentSchema = z.object({ content: z.string() });
const editsSchema = z.object({
  edits: z
    .array(z.object({ find: z.string(), replace: z.string() }))
    .min(1)
    .max(maxEdits),
});

type Step = { readonly path: string; readonly change: string };
interface Plan {
  readonly summary: string;
  readonly steps: readonly Step[];
}

function planSchema(maxSteps: number) {
  return z.object({
    summary: z.string(),
    steps: z
      .array(z.object({ path: z.string(), change: z.string() }))
      .min(1)
      .max(maxSteps),
  });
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

export async function runBuilder(deps: BuilderDeps): Promise<Result<void, RunFailure>> {
  const { asker, workspace, limits, markerId } = deps;

  const shown = (name: string, text: string) =>
    marked('file', markerId, `Name: ${name}\n\n${text}`);

  /** `text` with as many of the files after it as there is room for, those first named first. */
  async function withFiles(text: string, names: readonly string[]): Promise<string> {
    const blocks: string[] = [];
    let room = asker.roomBeside(text);
    for (const name of names) {
      const content = await workspace.read(name);
      const block = content === undefined ? undefined : `\n\n${shown(name, content)}`;
      if (block !== undefined && Buffer.byteLength(block) <= room) {
        blocks.push(block);
        room -= Buffer.byteLength(block);
      }
    }
    return text + blocks.join('');
  }

  async function chooseFiles(): Promise<Result<readonly string[], RunFailure>> {
    if (workspace.names.length === 0) {
      return ok([]);
    }
    const list = marked('files', markerId, workspace.names.join('\n'));
    const chosen = await asker.ask({
      ...{ name: 'choose_files', title: 'Choose the files to read', schema: filesSchema },
      text: [
        deps.prompt,
        `These are the project’s files${workspace.cut ? ', though not all of them: there are more than can be listed' : ''}.`,
        list,
        `Which of them must you read to make the change? Give at most ${String(maxChosenFiles)} names, exactly as listed, the most important first. Reply {"files": ["…"]}.`,
      ].join('\n\n'),
      check: ({ files }) => {
        const at = files.findIndex((name) => !workspace.names.includes(name));
        return at === -1 ? undefined : `"files.${String(at)}" is not a name from the list.`;
      },
    });
    return chosen.ok ? ok([...new Set(chosen.value.files)]) : chosen;
  }

  async function makePlan(read: readonly string[]): Promise<Result<Plan, RunFailure>> {
    const text = [
      deps.prompt,
      `Plan the change. Each step writes one file, new or existing, and no two steps write the same one; at most ${String(limits.steps)} steps. Files cannot be deleted or renamed. Say in "change" what the step does to the file, and in "summary" what the whole change does, in a sentence or two. Reply {"summary": "…", "steps": [{"path": "…", "change": "…"}]}.`,
      read.length === 0 ? 'No file was read.' : 'These are the files you asked to read.',
    ].join('\n\n');
    return asker.ask({
      ...{ name: 'plan_steps', title: 'Plan the change', schema: planSchema(limits.steps) },
      text: await withFiles(text, read),
      check: async ({ summary, steps }) => {
        if (summary.trim() === '' || summary.length > maxSummaryLength) {
          return `"summary" must have 1 to ${String(maxSummaryLength)} characters.`;
        }
        for (const [at, { path, change }] of steps.entries()) {
          if (change.trim() === '' || change.length > maxStepLength) {
            return `"steps.${String(at)}.change" must have 1 to ${String(maxStepLength)} characters.`;
          }
          if (steps.findIndex((step) => step.path === path) !== at) {
            return `"steps.${String(at)}.path" is in an earlier step too. Make it one step.`;
          }
          const refusal = await workspace.refusalOf(path);
          if (refusal !== undefined) {
            return `"steps.${String(at)}.path" cannot be used: ${refusal}`;
          }
        }
        return undefined;
      },
    });
  }

  /** The new text of the step's file. */
  async function writeFile(
    plan: Plan,
    at: number,
    step: Step,
    read: readonly string[],
  ): Promise<Result<string, RunFailure>> {
    const old = await workspace.read(step.path);
    const rewrite = old === undefined || Buffer.byteLength(old) <= maxRewrittenBytes;
    const steps = plan.steps.map(
      ({ path, change }, index) => `${String(index + 1)}. ${path}: ${change}`,
    );
    const how = rewrite
      ? 'Give the whole new text of the file. Reply {"content": "…"}.'
      : `Give the passages to change, at most ${String(maxEdits)}. Each "find" must be in the file exactly once, copied exactly, and "replace" takes its place. Reply {"edits": [{"find": "…", "replace": "…"}]}.`;
    const text = [
      deps.prompt,
      'This is your plan.',
      marked('plan', markerId, steps.join('\n')),
      `Do step ${String(at + 1)} now, and nothing of the other steps. Its file ${old === undefined ? 'does not exist yet' : 'comes first below, as it is now'}. ${how}`,
    ].join('\n\n');
    // What earlier steps wrote comes before what was only read: this step may build on it.
    const earlier = plan.steps.slice(0, at).map(({ path }) => path);
    const names = [...new Set([...earlier, ...read])].filter((name) => name !== step.path);
    const own = old === undefined ? text : `${text}\n\n${shown(step.path, old)}`;
    const question = {
      ...{ name: 'write_file', title: `Write file ${String(at + 1)} of ${String(steps.length)}` },
      text: await withFiles(own, names),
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

  const chosen = await chooseFiles();
  if (!chosen.ok) {
    return chosen;
  }
  const planned = await makePlan(chosen.value);
  if (!planned.ok) {
    return planned;
  }
  const { summary, steps } = planned.value;
  const showSteps = (done: number) =>
    deps.showPlan(
      steps.map(({ path, change }, at) => ({
        content: `${path}: ${change}`.slice(0, maxStepLength),
        status: at < done ? 'completed' : at === done ? 'in_progress' : 'pending',
      })),
    );
  for (const [at, step] of steps.entries()) {
    await showSteps(at);
    const text = await writeFile(planned.value, at, step, chosen.value);
    if (!text.ok) {
      return text;
    }
    const written = await workspace.write(step.path, text.value);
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

function withLineEnd(text: string): string {
  return text.endsWith('\n') ? text : `${text}\n`;
}
