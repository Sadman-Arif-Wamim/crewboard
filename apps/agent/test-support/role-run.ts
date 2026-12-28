// What a role's tests run it with: a workspace in memory, a model that answers from a list, and
// everything the run said and called.
import { ok } from '@crewboard/kernel';
import { createAsker, ticketRules } from '../src/ask.ts';
import { defaultLimits, type RunLimits } from '../src/limits.ts';
import type { PlanEntry, TicketDeps } from '../src/roles/role.ts';
import type { SummaryFolder } from '../src/summary.ts';
import type { Workspace } from '../src/workspace.ts';

export const markerId = 'example-id';
export const prompt = 'You have one job.\n\n<ticket-0>\nTitle: Say goodbye\n</ticket-0>';

export const block = (tag: string, text: string) =>
  `<${tag}-${markerId}>\n${text}\n</${tag}-${markerId}>`;

/**
 * A workspace in memory. A name in `refused` may not be written. With `listed`, there are more files
 * than those it names.
 */
export function aWorkspace(
  files: Record<string, string>,
  refused: readonly string[] = [],
  listed?: readonly string[],
) {
  const texts = new Map(Object.entries(files));
  const below = (folder: string) => [...texts.keys()].filter((name) => name.startsWith(folder));
  const workspace: Workspace = {
    names: listed ?? [...texts.keys()],
    cut: listed !== undefined,
    foldersHere: (known) => Promise.resolve(known.filter((folder) => below(folder).length > 0)),
    listBelow: (folders) => Promise.resolve({ names: folders.flatMap(below), cut: false }),
    admit: (names) => Promise.resolve(names.filter((name) => texts.has(name))),
    read: (name) => Promise.resolve(texts.get(name)),
    refusalOf: (name) => Promise.resolve(refused.includes(name) ? 'it is refused.' : undefined),
    write: (name, text) => {
      texts.set(name, text);
      return Promise.resolve(ok(undefined));
    },
  };
  return { workspace, texts };
}

export interface RunOptions {
  readonly limits?: Partial<RunLimits>;
  readonly contextTokens?: number;
  /** The folders of the project's summary; without them the board has none. */
  readonly folders?: readonly SummaryFolder[];
}

/** What a run gets, with a model that gives these replies in turn, and what it did with it. */
export function aRun(
  replies: readonly unknown[],
  { workspace }: { readonly workspace: Workspace },
  options: RunOptions = {},
) {
  const questions: { name: string; text: string }[] = [];
  const said: string[] = [];
  const plans: (readonly PlanEntry[])[] = [];
  const calls: unknown[][] = [];
  const limits = { ...defaultLimits, ...options.limits };
  const asker = createAsker({
    model: {
      ask: ({ name, messages }) => {
        const reply = replies[questions.length];
        questions.push({ name, text: messages[1]?.content ?? '' });
        return Promise.resolve(ok({ kind: 'whole', text: JSON.stringify(reply ?? null) }));
      },
    },
    ...{ rules: ticketRules, limits, contextTokens: options.contextTokens ?? 16_384 },
    begin: () => Promise.resolve({ beat: () => undefined, end: () => Promise.resolve() }),
    signal: new AbortController().signal,
  });
  const deps: TicketDeps = {
    ...{ prompt, markerId, asker, workspace, limits },
    summaryFolders: () => Promise.resolve(options.folders),
    say: (text) => {
      said.push(text);
      return Promise.resolve();
    },
    showPlan: (entries) => {
      plans.push(entries);
      return Promise.resolve();
    },
    callTool: (tool, args) => {
      calls.push([tool, args]);
      return Promise.resolve();
    },
  };
  return { deps, questions, said, plans, calls };
}
