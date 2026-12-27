// Whether crewboard's pipeline runs a project's tests, in words (ADR 0055). The commands may come
// from the project's own pipeline file: untrusted, so they are only ever shown as text.
import { queryOptions } from '@tanstack/react-query';
import type { Api, ProjectSummary } from './api.ts';

/** How often the summary is asked for again while crewboard has not read the project yet. */
export const unreadRefetchMs = 15_000;

export function projectSummaryQuery(api: Api, organizationId: string, projectId: string) {
  return queryOptions({
    queryKey: ['project-summary', organizationId, projectId],
    queryFn: () => api.projectSummary(organizationId, projectId),
    refetchInterval: (query) => (query.state.data?.summary === null ? unreadRefetchMs : false),
  });
}

/** A command as a person would type it; an argument with a space or a quote is quoted. */
export function commandText(command: readonly string[]): string {
  return command
    .map((word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : JSON.stringify(word)))
    .join(' ');
}

export interface AdviceWords {
  readonly title: string;
  readonly text: string;
  /** A pipeline file to add, and what else it takes. */
  readonly file?: { readonly path: string; readonly text: string; readonly note: string };
}

function runs(commands: readonly (readonly string[])[]): string {
  return commands.length === 0 ? 'no tests' : commands.map(commandText).join(' and ');
}

/** What to tell the project's people; undefined when there is nothing to say. */
export function adviceWords({ summary, test_advice }: ProjectSummary): AdviceWords | undefined {
  if (summary === null) {
    return undefined;
  }
  const { found_test: found, pipeline } = summary;
  const running = runs(pipeline.test_commands);
  const { kind, pipeline_file: file } = test_advice;
  switch (kind) {
    case 'add_pipeline': {
      if (found === null || file === null) {
        return undefined;
      }
      const program = found.command[0] ?? '';
      return {
        title: 'crewboard runs another test command than this project’s',
        text: `${found.told_by} speaks for ${commandText(found.command)}, but without a pipeline file crewboard runs ${running}. To run the project’s own tests, add this file to main:`,
        file: { ...file, note: `The runners’ sandbox image must have ${program}.` },
      };
    }
    case 'pipeline_differs':
      return found === null
        ? undefined
        : {
            title: 'The pipeline file names another test command',
            text: `The project’s pipeline file runs ${running}, while ${found.told_by} speaks for ${commandText(found.command)}. The pipeline file decides. If that is what you want, there is nothing to do.`,
          };
    case 'no_tests_found':
      return {
        title: 'No tests found',
        text: `crewboard found no test command in main. Without a pipeline file it runs ${running}, which fails until the project has such tests or a .crewboard/pipeline.json that names another command.`,
      };
    case 'invalid_pipeline':
      return {
        title: 'The pipeline file is not valid',
        text: 'crewboard cannot use the .crewboard/pipeline.json on main, so no ticket can start. Start a ticket to see what is wrong with it.',
      };
    case 'none':
    default:
      return undefined;
  }
}
