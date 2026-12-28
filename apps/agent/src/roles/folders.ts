// One more question for a project with more files than can be listed (ADR 0056): in which folders
// to look. It shows the model the project's folders and nothing else of its summary.
import { ok, type Result } from '@crewboard/kernel';
import { z } from 'zod';
import type { RunFailure } from '../limits.ts';
import { marked } from '../marked.ts';
import type { SummaryFolder } from '../summary.ts';
import type { ReadingDeps } from './role.ts';

const maxChosenFolders = 8;
/** The most the folders may take in the question, even where the model's context has more room. */
const maxFolderBytes = 8 * 1024;

const foldersSchema = z.object({ folders: z.array(z.string()).max(maxChosenFolders) });

const depthOf = (folder: string) => folder.split('/').length;

/**
 * Those of `folders` that there is room for, as the question shows them: what is nearest the top
 * comes before what is deeper, and on one level the larger ones. One the summary does not have comes
 * first, since nothing else tells the model of it.
 */
function shownFolders(
  folders: readonly string[],
  summary: readonly SummaryFolder[],
  mostBytes: number,
): ReadonlyMap<string, string> {
  const counts = new Map(summary.map(({ path, files }) => [path, files]));
  const filesIn = (folder: string) => counts.get(folder) ?? Number.MAX_SAFE_INTEGER;
  const byDepth = folders.toSorted(
    (a, b) => depthOf(a) - depthOf(b) || filesIn(b) - filesIn(a) || (a < b ? -1 : 1),
  );
  const shown: [folder: string, line: string][] = [];
  let bytes = 0;
  for (const folder of byDepth) {
    const files = counts.get(folder);
    const line = files === undefined ? folder : `${folder} (${String(files)})`;
    const size = Buffer.byteLength(line) + 1;
    // One long name is passed over; there may be room for the next.
    if (bytes + size <= mostBytes) {
      bytes += size;
      shown.push([folder, line]);
    }
  }
  return new Map(shown.sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** A folder as the list has it, also when the model copied its number or left out the last slash. */
function folderOf(reply: string): string {
  // Only behind a slash, since a folder's own name may end like that too.
  const folder = reply.replace(/(?<=\/) \(\d+\)$/, '');
  return folder.endsWith('/') ? folder : `${folder}/`;
}

/**
 * Has the model pick the folders to list files from. None when there is no summary, nothing to pick
 * from, or no usable reply: then the run goes on with the files nearest the top.
 */
export async function chooseFolders(
  deps: ReadingDeps,
  purpose: string,
): Promise<Result<readonly string[], RunFailure>> {
  const { asker, workspace, markerId } = deps;
  const summary = await deps.summaryFolders();
  if (summary === undefined) {
    return ok([]);
  }
  const here = await workspace.foldersHere(summary.map(({ path }) => path));
  const textWith = (lines: readonly string[]) =>
    [
      deps.prompt,
      'The project has more files than can be listed at once. These are its folders, or the largest of them. The number after a folder says about how many files are in it and its subfolders.',
      marked('folders', markerId, lines.join('\n')),
      `In which of them are the files that you must read ${purpose}? You are shown the names of the files in the folders you pick, and may then choose among them. The fewer files a folder has, the more of them can be shown, so pick a subfolder where you can. The files at the project’s top are shown in any case. Give at most ${String(maxChosenFolders)} folders, exactly as listed but without the number, the most important first. Reply {"folders": ["…"]}.`,
    ].join('\n\n');
  const room = Math.min(maxFolderBytes, asker.roomBeside(textWith([])));
  const shown = shownFolders(here, summary, room);
  if (shown.size === 0) {
    return ok([]);
  }
  const chosen = await asker.ask({
    ...{ name: 'choose_folders', title: 'Choose the folders to look in', schema: foldersSchema },
    text: textWith([...shown.values()]),
    check: ({ folders }) => {
      const at = folders.findIndex((folder) => !shown.has(folderOf(folder)));
      return at === -1 ? undefined : `"folders.${String(at)}" is not a folder from the list.`;
    },
  });
  if (chosen.ok) {
    return ok([...new Set(chosen.value.folders.map(folderOf))]);
  }
  // The question is there to help. A model that cannot answer it still gets the usual one.
  return chosen.error.code === 'InvalidReply' ? ok([]) : chosen;
}
