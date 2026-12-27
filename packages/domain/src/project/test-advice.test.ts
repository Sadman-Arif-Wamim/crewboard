import { describe, expect, it } from 'vitest';
import type { ProjectSummary } from './project-summary.ts';
import { testAdvice } from './test-advice.ts';

const pnpm = { tool: 'pnpm', file: 'package.json' } as const;

const pipeline = (
  source: 'default' | 'file',
  ...testCommands: string[][]
): ProjectSummary['pipeline'] => ({ source, testCommands, isCut: false });

describe('testAdvice', () => {
  it('says nothing when the pipeline runs the command that was found', () => {
    expect(testAdvice({ test: pnpm, pipeline: pipeline('file', ['x'], ['pnpm', 'test']) })).toBe(
      'none',
    );
    expect(testAdvice({ test: pnpm, pipeline: pipeline('file', ['pnpm', 'run', 'test']) })).toBe(
      'none',
    );
    const bun = { tool: 'bun', file: 'package.json' } as const;
    expect(testAdvice({ test: bun, pipeline: pipeline('file', ['bun', 'run', 'test']) })).toBe(
      'none',
    );
  });

  it('suggests a file only to a project that has none', () => {
    expect(testAdvice({ test: pnpm, pipeline: pipeline('default', ['npm', 'test']) })).toBe(
      'add_pipeline',
    );
    expect(testAdvice({ test: pnpm, pipeline: pipeline('file', ['npm', 'test']) })).toBe(
      'pipeline_differs',
    );
    expect(testAdvice({ test: pnpm, pipeline: pipeline('file') })).toBe('pipeline_differs');
  });

  it('says that no tests were found only when nobody chose what runs', () => {
    expect(testAdvice({ test: null, pipeline: pipeline('default', ['npm', 'test']) })).toBe(
      'no_tests_found',
    );
    expect(testAdvice({ test: null, pipeline: pipeline('file', ['example']) })).toBe('none');
  });

  it('claims no difference when it does not know every command', () => {
    const cut = { ...pipeline('file', ['x']), isCut: true };
    expect(testAdvice({ test: pnpm, pipeline: cut })).toBe('none');
  });

  it('says that a pipeline file is invalid, whatever was found', () => {
    const invalid = { source: 'invalid' } as const;
    expect(testAdvice({ test: pnpm, pipeline: invalid })).toBe('invalid_pipeline');
    expect(testAdvice({ test: null, pipeline: invalid })).toBe('invalid_pipeline');
  });
});
