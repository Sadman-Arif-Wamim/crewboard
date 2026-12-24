// What the roles share: what a run works with, and how a question comes to hold the project's files.
import { ok, type Result } from '@crewboard/kernel';
import { z } from 'zod';
import type { Asker } from '../ask.ts';
import type { RunFailure, RunLimits } from '../limits.ts';
import { marked } from '../marked.ts';
import type { Workspace } from '../workspace.ts';

const maxChosenFiles = 12;

export interface ReadingDeps {
  /** The job's prompt: the contract's instructions, then the brief, or the ticket and any report. */
  readonly prompt: string;
  /** The random ID of this run's tags. */
  readonly markerId: string;
  readonly asker: Asker;
  readonly workspace: Pick<Workspace, 'names' | 'cut' | 'read'>;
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

/** Has the model name the files it wants to read `for` its work, such as `to make the change`. */
export async function chooseFiles(
  deps: ReadingDeps,
  purpose: string,
): Promise<Result<readonly string[], RunFailure>> {
  const { asker, workspace } = deps;
  if (workspace.names.length === 0) {
    return ok([]);
  }
  const chosen = await asker.ask({
    ...{ name: 'choose_files', title: 'Choose the files to read', schema: filesSchema },
    text: [
      deps.prompt,
      `These are the project’s files${workspace.cut ? ', though not all of them: there are more than can be listed' : ''}.`,
      marked('files', deps.markerId, workspace.names.join('\n')),
      `Which of them must you read ${purpose}? Give at most ${String(maxChosenFiles)} names, exactly as listed, the most important first. Reply {"files": ["…"]}.`,
    ].join('\n\n'),
    check: ({ files }) => {
      const at = files.findIndex((name) => !workspace.names.includes(name));
      return at === -1 ? undefined : `"files.${String(at)}" is not a name from the list.`;
    },
  });
  return chosen.ok ? ok([...new Set(chosen.value.files)]) : chosen;
}
