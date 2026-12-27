// Whether a project's pipeline runs the tests the project seems to have (ADR 0055). Only a hint: the
// pipeline decides what runs, and nothing here changes that.
import type { ProjectSummary } from './project-summary.ts';
import { testCommands } from './test-command.ts';

export type TestAdvice =
  /** Nothing to say: the pipeline runs the command that was found, or it cannot be told. */
  | 'none'
  /** The project has no pipeline file, and the default pipeline runs another command. */
  | 'add_pipeline'
  /** The project's own pipeline file runs another command, or none. */
  | 'pipeline_differs'
  /** The default pipeline runs its command although no tests were found. */
  | 'no_tests_found'
  /** The project's pipeline file breaks the rules, so no ticket can start. */
  | 'invalid_pipeline';

/** `npm run test` is `npm test` in more words. */
const inShort = (command: readonly string[]) => command.filter((word) => word !== 'run').join(' ');

export function testAdvice({
  test,
  pipeline,
}: Pick<ProjectSummary, 'test' | 'pipeline'>): TestAdvice {
  if (pipeline.source === 'invalid') {
    return 'invalid_pipeline';
  }
  const isDefault = pipeline.source === 'default';
  if (test === null) {
    return isDefault ? 'no_tests_found' : 'none';
  }
  const found = inShort(testCommands[test.tool]);
  if (pipeline.isCut || pipeline.testCommands.some((command) => inShort(command) === found)) {
    return 'none';
  }
  return isDefault ? 'add_pipeline' : 'pipeline_differs';
}
