import { describe, expect, it } from 'vitest';
import type { ProjectSummary } from './api.ts';
import { adviceWords, commandText } from './test-advice.ts';

type Advice = ProjectSummary['test_advice'];
type Summary = NonNullable<ProjectSummary['summary']>;

const found = { command: ['make', 'test'], told_by: 'Makefile' };
const file = { path: '.crewboard/pipeline.json', text: '{}\n' };

function words(
  kind: Advice['kind'],
  changes: Partial<Summary> = {},
  pipelineFile: Advice['pipeline_file'] = null,
) {
  return adviceWords({
    summary: {
      ...{ commit: 'a'.repeat(40), files: 1, is_partial: false, folders: [], languages: [] },
      ...{ hidden_folders: 0, unnamed_folders: 0, found_test: found, found_install: null },
      pipeline: { source: 'default', test_commands: [['npm', 'test']], is_cut: false },
      readme: null,
      ...changes,
    },
    test_advice: { kind, pipeline_file: pipelineFile },
  });
}

describe('adviceWords', () => {
  it('says nothing when there is nothing to say, or nothing is known yet', () => {
    expect(words('none')).toBeUndefined();
    const unread = { summary: null, test_advice: { kind: 'none', pipeline_file: null } } as const;
    expect(adviceWords(unread)).toBeUndefined();
  });

  it('shows a project without a pipeline file the one to add', () => {
    const advice = words('add_pipeline', {}, file);
    expect(advice?.text).toContain('Makefile speaks for make test');
    expect(advice?.text).toContain('crewboard runs npm test');
    expect(advice?.file).toEqual({ ...file, note: 'The runners’ sandbox image must have make.' });
  });

  it('only says that they differ when the project has a pipeline file', () => {
    const commands = [
      ['npm', 'test'],
      ['sh', '-c', 'make lint'],
    ];
    const advice = words('pipeline_differs', {
      pipeline: { source: 'file', test_commands: commands, is_cut: false },
    });
    expect(advice?.text).toContain('runs npm test and sh -c "make lint", while Makefile');
    expect(advice?.text).toContain('The pipeline file decides.');
    expect(advice).not.toHaveProperty('file');
  });

  it('says that a pipeline file without a test command runs no tests', () => {
    const advice = words('pipeline_differs', {
      pipeline: { source: 'file', test_commands: [], is_cut: false },
    });
    expect(advice?.text).toContain('runs no tests, while');
  });

  it('offers no file when no tests were found, or when the file is invalid', () => {
    expect(words('no_tests_found', { found_test: null })).toEqual({
      title: 'No tests found',
      text: expect.stringContaining('it runs npm test, which fails until') as unknown,
    });
    expect(words('invalid_pipeline')).toEqual({
      title: 'The pipeline file is not valid',
      text: expect.stringContaining('no ticket can start') as unknown,
    });
  });
});

describe('commandText', () => {
  it('quotes only what a person would have to', () => {
    expect(commandText(['go', 'test', './...'])).toBe('go test ./...');
    expect(commandText(['sh', '-c', 'a "b"', ''])).toBe('sh -c "a \\"b\\"" ""');
  });
});
