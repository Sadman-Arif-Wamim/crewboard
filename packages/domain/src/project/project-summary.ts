// What crewboard tells agents and people about a project's main (ADR 0055): its folders, languages,
// test command and the start of its README. All of it describes one commit. What the repository's
// files say is untrusted: it is only ever shown as data, and each part has a limit of its own, so
// that the whole never exceeds `maxSummaryBytes`.
import { z } from 'zod';
import { utf8Bytes } from '../stage-job/utf8.ts';
import { maxLanguages } from './languages.ts';
import { maxTreeFolders } from './folder-tree.ts';
import { installTools, testTools } from './test-command.ts';

/**
 * The version of what a summary holds and how it is told from the files. Raise it with any change to
 * either: the worker then makes every project's summary again, and until then no reader takes an
 * older one for a new one.
 */
export const summaryFormat = 1;

/** The most a summary may take as JSON. The parts below keep it under this. */
export const maxSummaryBytes = 16 * 1024;
/** The most the start of the README may take, as JSON writes it. */
export const maxReadmeBytes = 4 * 1024;
/** The most test commands of the pipeline that are repeated, and the most they may take as JSON. */
const maxPipelineCommands = 4;
const maxPipelineCommandBytes = 1024;

const count = z.int().min(0);

const summarySchema = z.strictObject({
  tree: z.strictObject({
    files: count,
    folders: z
      .array(z.strictObject({ path: z.string(), files: count, hidden: count }))
      .max(maxTreeFolders),
    hidden: count,
    unnamed: count,
    /** The project has more files than were counted. */
    isPartial: z.boolean(),
  }),
  languages: z
    .array(z.strictObject({ name: z.string(), percent: z.int().min(1).max(100) }))
    .max(maxLanguages),
  /** The test command that the project's files speak for. */
  test: z.strictObject({ tool: z.enum(testTools), file: z.string() }).nullable(),
  /** The package manager whose lockfile the project has. */
  install: z.enum(installTools).nullable(),
  /** What the pipeline runs as tests, which is what counts. */
  pipeline: z.discriminatedUnion('source', [
    z.strictObject({
      /** Whether the project has a pipeline file of its own. */
      source: z.enum(['default', 'file']),
      testCommands: z.array(z.array(z.string())).max(maxPipelineCommands),
      /** Whether it has more commands than are repeated here. */
      isCut: z.boolean(),
    }),
    z.strictObject({ source: z.literal('invalid') }),
  ]),
  readme: z
    .discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('shown'),
        file: z.string(),
        text: z.string(),
        isCut: z.boolean(),
      }),
      z.strictObject({
        kind: z.literal('omitted'),
        file: z.string(),
        reason: z.enum(['link', 'git_lfs', 'not_text', 'too_large', 'empty']),
      }),
    ])
    .nullable(),
});

/** What a project's main holds, at one commit. */
export type ProjectSummary = z.infer<typeof summarySchema>;
export type SummaryPipeline = ProjectSummary['pipeline'];
export type SummaryReadme = NonNullable<ProjectSummary['readme']>;

/** Reads a stored summary of `summaryFormat`; undefined for anything else. */
export function parseProjectSummary(input: unknown): ProjectSummary | undefined {
  return summarySchema.safeParse(input).data;
}

/**
 * Characters that a person does not see: controls, text direction marks, and those that Unicode has
 * programs ignore. A model reads them all the same, and some spell out whole sentences. Lines and
 * tabs stay, and so do the joiners and the two selectors that emoji and some scripts are written with.
 */
const invisible =
  /(?![\n\t])\p{Cc}|(?!\u200c|\u200d|\ufe0e|\ufe0f)\p{Default_Ignorable_Code_Point}|[\ufff9-\ufffb]/gu;

/** The text without its HTML comments, which nobody sees where a README is shown. */
function withoutComments(text: string): string {
  let shown = '';
  let from = 0;
  for (let at = text.indexOf('<!--'); at !== -1; at = text.indexOf('<!--', from)) {
    shown += text.slice(from, at);
    const end = text.indexOf('-->', at + 4);
    if (end === -1) {
      // It hides the rest of the page.
      return shown;
    }
    from = end + 3;
  }
  return shown + text.slice(from);
}

/** The pipeline's test commands, each once, as far as there is room for them. */
export function summaryPipeline(
  source: 'default' | 'file',
  commands: readonly (readonly string[])[],
): SummaryPipeline {
  // A file may write half a character, which no database stores.
  const shown = commands.map((command) =>
    command.map((word) => word.toWellFormed().replaceAll(invisible, '\uFFFD')),
  );
  const distinct = [...new Map(shown.map((command) => [JSON.stringify(command), command]))];
  const testCommands: string[][] = [];
  let bytes = 0;
  for (const [json, command] of distinct.slice(0, maxPipelineCommands)) {
    bytes += utf8Bytes(json) + 1;
    if (bytes > maxPipelineCommandBytes) {
      break;
    }
    testCommands.push(command);
  }
  return { source, testCommands, isCut: testCommands.length < distinct.length };
}

/** A README's name at the top of a project, in any case. */
export const readmeName = /^readme(\.(md|markdown|rst|adoc|txt))?$/i;

/** The README to show, of the names at the top of a project; a Markdown one before others. */
export function chooseReadme(names: readonly string[]): string | undefined {
  const isMarkdown = (name: string) => /\.(md|markdown)$/i.test(name);
  return names
    .filter((name) => readmeName.test(name))
    .sort((a, b) => Number(isMarkdown(b)) - Number(isMarkdown(a)) || (a < b ? -1 : 1))[0];
}

/** The start of `text`, cut between two characters as a reader sees them. */
function startOf(text: string, mostBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const { segment, index } of new Intl.Segmenter('en').segment(text)) {
    // As JSON writes it, without the quotes around it: a line break takes two bytes there.
    bytes += utf8Bytes(JSON.stringify(segment)) - 2;
    if (bytes > mostBytes) {
      break;
    }
    end = index + segment.length;
  }
  return text.slice(0, end);
}

/** The start of a README; `text` is undefined when the file is not UTF-8. */
export function readmeStart(file: string, text: string | undefined): SummaryReadme {
  if (text === undefined || text.includes('\0')) {
    return { kind: 'omitted', file, reason: 'not_text' };
  }
  if (text.startsWith('version https://git-lfs.github.com/spec/')) {
    return { kind: 'omitted', file, reason: 'git_lfs' };
  }
  const plain = withoutComments(text)
    .replaceAll(/\r\n?|[\u2028\u2029]/g, '\n')
    .replaceAll(invisible, '')
    .trim();
  if (plain === '') {
    return { kind: 'omitted', file, reason: 'empty' };
  }
  const start = startOf(plain, maxReadmeBytes);
  if (start === '') {
    // One character with thousands of marks on it.
    return { kind: 'omitted', file, reason: 'not_text' };
  }
  return { kind: 'shown', file, text: start, isCut: start.length < plain.length };
}
