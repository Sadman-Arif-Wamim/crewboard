import { installCommands, testCommands, type ProjectSummary } from '@crewboard/domain';
import { z } from 'zod';

const command = z.array(z.string()).describe('The program and its arguments.');

/** A project's summary, as members and agents get it. Names and texts are the repository's own. */
export const summarySchema = z.object({
  files: z.number().int(),
  is_partial: z.boolean().describe('True when the project has more files than were counted.'),
  folders: z
    .array(
      z.object({
        path: z.string(),
        files: z.number().int().describe('Those of its subfolders included.'),
        hidden: z.number().int().describe('How many of its subfolders are not listed.'),
      }),
    )
    .describe('The largest folders; each one comes before its subfolders.'),
  hidden_folders: z.number().int().describe('How many top-level folders are not listed.'),
  unnamed_folders: z
    .number()
    .int()
    .describe(
      'How many folders have a name that is not repeated here, such as one with a line break.',
    ),
  languages: z.array(z.object({ name: z.string(), percent: z.number().int() })),
  found_test: z
    .object({ command, told_by: z.string().describe('The file that speaks for it.') })
    .nullable()
    .describe('The test command that the project’s files speak for. Only a hint.'),
  found_install: command
    .nullable()
    .describe('How its lockfile says dependencies are installed; null without a lockfile.'),
  pipeline: z
    .object({
      source: z.enum(['default', 'file', 'invalid']),
      test_commands: z.array(command),
      is_cut: z.boolean().describe('True when it has more commands than are listed.'),
    })
    .describe('What crewboard runs as tests: this decides, not found_test.'),
  readme: z
    .object({
      file: z.string(),
      text: z.string().nullable().describe('Its start; null when it is left out.'),
      is_cut: z.boolean(),
      left_out: z.enum(['link', 'git_lfs', 'not_text', 'too_large', 'empty']).nullable(),
    })
    .nullable()
    .describe('Null when the project has none at its top.'),
});

export function summaryBody(summary: ProjectSummary): z.input<typeof summarySchema> {
  const { tree, languages, test, install, pipeline, readme } = summary;
  return {
    files: tree.files,
    is_partial: tree.isPartial,
    folders: tree.folders.map((folder) => ({ ...folder, path: `${folder.path}/` })),
    hidden_folders: tree.hidden,
    unnamed_folders: tree.unnamed,
    languages,
    found_test:
      test === null ? null : { command: [...testCommands[test.tool]], told_by: test.file },
    found_install: install === null ? null : [...installCommands[install]],
    pipeline:
      pipeline.source === 'invalid'
        ? { source: 'invalid', test_commands: [], is_cut: false }
        : {
            source: pipeline.source,
            test_commands: pipeline.testCommands,
            is_cut: pipeline.isCut,
          },
    readme:
      readme === null
        ? null
        : {
            file: readme.file,
            text: readme.kind === 'shown' ? readme.text : null,
            is_cut: readme.kind === 'shown' && readme.isCut,
            left_out: readme.kind === 'omitted' ? readme.reason : null,
          },
  };
}
