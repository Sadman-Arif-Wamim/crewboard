// What the roles share: what a run works with, and how a question comes to hold the project's files.
import { ok, type Result } from '@crewboard/kernel';
import { z } from 'zod';
import type { Asker } from '../ask.ts';
import type { RunFailure, RunLimits } from '../limits.ts';
import type { Listing } from '../listing.ts';
import { marked } from '../marked.ts';
import type { SummaryFolder } from '../summary.ts';
import type { Workspace } from '../workspace.ts';
import { chooseFolders } from './folders.ts';

const maxChosenFiles = 12;

export interface ReadingDeps {
  /** The job's prompt: the contract's instructions, then the brief, or the ticket and any report. */
  readonly prompt: string;
  /** The random ID of this run's tags. */
  readonly markerId: string;
  readonly asker: Asker;
  readonly workspace: Pick<Workspace, 'names' | 'cut' | 'read' | 'foldersHere' | 'listBelow'>;
  /** The folders in the board's summary of the project; undefined if it has none for this run. */
  readonly summaryFolders: () => Promise<readonly SummaryFolder[] | undefined>;
}

export interface PlanEntry {
  readonly content: string;
  readonly status: 'pending' | 'in_progress' | 'completed';
}

/** The board's tools for a run that changes files. Every released builder and QA contract has them. */
export const ticketTools = ['post_progress', 'request_review'] as const;
export type TicketTool = (typeof ticketTools)[number];

/** What a run that works on a ticket has: the builder's and the QA role's. */
export interface TicketDeps extends ReadingDeps {
  readonly workspace: Workspace;
  readonly limits: RunLimits;
  readonly say: (text: string) => Promise<void>;
  readonly showPlan: (entries: readonly PlanEntry[]) => Promise<void>;
  /** Calls one of the board's tools. The run goes on if the board refuses. */
  readonly callTool: (tool: TicketTool, args: Readonly<Record<string, string>>) => Promise<void>;
}

const filesSchema = z.object({ files: z.array(z.string()).max(maxChosenFiles) });

/** One of the project's files, as a question shows it. */
export function shownFile({ markerId }: ReadingDeps, name: string, text: string): string {
  return marked('file', markerId, `Name: ${name}\n\n${text}`);
}

/** `text` with as many of the files after it as there is room for, those first named first. */
export async function withFiles(
  deps: ReadingDeps,
  text: string,
  names: readonly string[],
): Promise<{ readonly text: string; readonly shown: readonly string[] }> {
  const blocks: string[] = [];
  const shown: string[] = [];
  let room = deps.asker.roomBeside(text);
  for (const name of names) {
    const content = await deps.workspace.read(name);
    const block = content === undefined ? undefined : `\n\n${shownFile(deps, name, content)}`;
    if (block !== undefined && Buffer.byteLength(block) <= room) {
      blocks.push(block);
      shown.push(name);
      room -= Buffer.byteLength(block);
    }
  }
  return { text: text + blocks.join(''), shown };
}

/**
 * Has the model name the files it wants to read `for` its work, such as `to make the change`. In a
 * project with more files than can be listed, it first picks the folders to look in.
 */
export async function chooseFiles(
  deps: ReadingDeps,
  purpose: string,
): Promise<Result<readonly string[], RunFailure>> {
  const { asker, workspace } = deps;
  const folders = workspace.cut ? await chooseFolders(deps, purpose) : ok([]);
  if (!folders.ok) {
    return folders;
  }
  const textWith = (which: string, { names, cut }: Listing) =>
    [
      deps.prompt,
      `These are ${which}${cut ? ', though not all of them: there are more than can be listed' : ''}.`,
      marked('files', deps.markerId, names.join('\n')),
      `Which of them must you read ${purpose}? Give at most ${String(maxChosenFiles)} names, exactly as listed, the most important first. Reply {"files": ["…"]}.`,
    ].join('\n\n');
  const picked = 'the files at the project’s top and in the folders you picked';
  // Names deeper down are longer, so this list may need more room than the one it replaces.
  const room = asker.roomBeside(textWith(picked, { names: [], cut: true }));
  const below =
    folders.value.length === 0 ? undefined : await workspace.listBelow(folders.value, room);
  const listing = below ?? workspace;
  if (listing.names.length === 0) {
    return ok([]);
  }
  const chosen = await asker.ask({
    ...{ name: 'choose_files', title: 'Choose the files to read', schema: filesSchema },
    text: textWith(below === undefined ? 'the project’s files' : picked, listing),
    check: ({ files }) => {
      const at = files.findIndex((name) => !listing.names.includes(name));
      return at === -1 ? undefined : `"files.${String(at)}" is not a name from the list.`;
    },
  });
  return chosen.ok ? ok([...new Set(chosen.value.files)]) : chosen;
}
