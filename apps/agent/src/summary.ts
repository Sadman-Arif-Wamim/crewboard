// The folders of the project's summary, as the board's get_project_summary gives them (ADR 0055).
// Their names are the repository's own, and the summary may describe another commit than the run's:
// so a folder counts only once it is found in the workspace. The rest of the summary is not used.
import { z } from 'zod';

export const summaryTool = 'get_project_summary';

export interface SummaryFolder {
  /** From the project's top, with forward slashes, one at its end included. */
  readonly path: string;
  /** The files in it, those of its subfolders included. */
  readonly files: number;
}

const answerSchema = z.object({ status: z.literal('ready'), project: z.string() });
const projectSchema = z.object({
  folders: z.array(z.object({ path: z.string(), files: z.number() })),
});

/** The JSON between the answer's tags; undefined if it is not that. */
function markedJson(text: string): unknown {
  const [, , json] = /^<project-([0-9a-f]+)>\n(.*)\n<\/project-\1>$/.exec(text) ?? [];
  try {
    return json === undefined ? undefined : JSON.parse(json);
  } catch {
    return undefined;
  }
}

/** The folders in the tool's structured answer; undefined while the project has no summary. */
export function summaryFolders(content: unknown): readonly SummaryFolder[] | undefined {
  const answer = answerSchema.safeParse(content);
  return answer.success
    ? projectSchema.safeParse(markedJson(answer.data.project)).data?.folders
    : undefined;
}
