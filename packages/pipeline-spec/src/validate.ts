import { err, ok, type Result } from '@crewboard/kernel';
import type { z } from 'zod';
import {
  maxPipelineFileBytes,
  maxStages,
  pipelineFileSchema,
  stageOf,
  type PipelineSpec,
  type Stage,
} from './spec.ts';

/** One thing wrong with a pipeline file, where it is, and what is wrong. */
export interface PipelineProblem {
  /**
   * Where in the file, such as `stages[1].retry.max_attempts`. Empty when it is about the whole
   * file, such as text that is not JSON.
   */
  readonly path: string;
  readonly message: string;
}

export type PipelineResult = Result<PipelineSpec, readonly PipelineProblem[]>;

function pathOf(path: readonly PropertyKey[]): string {
  return path
    .map((key, index) => {
      if (typeof key === 'number') {
        return `[${String(key)}]`;
      }
      return index === 0 ? String(key) : `.${String(key)}`;
    })
    .join('');
}

function problemsOf(issue: z.core.$ZodIssue): readonly PipelineProblem[] {
  if (issue.code === 'unrecognized_keys') {
    return issue.keys.map((key) => ({
      path: pathOf([...issue.path, key]),
      message: `A pipeline file has no field named "${key}".`,
    }));
  }
  return [{ path: pathOf(issue.path), message: issue.message }];
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The rules between stages, read from the raw input so they are reported even when a stage has
 * problems of its own: how many stages there are, unique names, one merge stage that comes last,
 * and a person deciding before anything is merged or done (architecture rule 10).
 */
function stageRuleProblems(input: unknown): readonly PipelineProblem[] {
  const stages = isRecord(input) ? input['stages'] : undefined;
  if (!Array.isArray(stages)) {
    return [];
  }
  const problems: PipelineProblem[] = [];
  if (stages.length === 0) {
    problems.push({ path: 'stages', message: 'A pipeline needs at least one stage.' });
  }
  if (stages.length > maxStages) {
    problems.push({
      path: 'stages',
      message: `A pipeline has at most ${String(maxStages)} stages.`,
    });
  }
  const fields = stages.map((stage: unknown) => ({
    name: isRecord(stage) && typeof stage['name'] === 'string' ? stage['name'] : undefined,
    kind: isRecord(stage) ? stage['kind'] : undefined,
  }));
  const named = new Set<string>();
  for (const [index, { name }] of fields.entries()) {
    if (name === undefined) {
      continue;
    }
    if (named.has(name)) {
      problems.push({
        path: `stages[${String(index)}].name`,
        message: `Another stage is already named "${name}".`,
      });
    }
    named.add(name);
  }
  const merges = fields.flatMap(({ kind }, index) => (kind === 'merge' ? [index] : []));
  const [merge, ...extraMerges] = merges;
  const isHuman = ({ kind }: { readonly kind: unknown }) => kind === 'human';
  if (merge === undefined) {
    if (stages.length > 0 && !fields.some(isHuman)) {
      problems.push({
        path: 'stages',
        message:
          'A pipeline needs a human stage: a ticket is done only when a person approves it (architecture rule 10).',
      });
    }
    return problems;
  }
  for (const index of extraMerges) {
    problems.push({
      path: `stages[${String(index)}].kind`,
      message: 'A pipeline has at most one merge stage.',
    });
  }
  if (merge !== stages.length - 1) {
    problems.push({
      path: `stages[${String(merge)}].kind`,
      message: 'The merge stage must be the last stage.',
    });
  }
  if (!fields.slice(0, merge).some(isHuman)) {
    problems.push({
      path: `stages[${String(merge)}].kind`,
      message:
        'A merge stage needs a human stage before it: people decide what is merged (architecture rule 10).',
    });
  }
  return problems;
}

/**
 * Checks a pipeline given as parsed JSON. On failure it answers every problem it found, each
 * with its path, not only the first.
 */
export function validatePipelineSpec(input: unknown): PipelineResult {
  const parsed = pipelineFileSchema.safeParse(input);
  const problems = [
    ...(parsed.success ? [] : parsed.error.issues.flatMap(problemsOf)),
    ...stageRuleProblems(input),
  ];
  if (!parsed.success || problems.length > 0) {
    return err(problems);
  }
  const [first, ...rest] = parsed.data.stages.map(stageOf);
  if (first === undefined) {
    throw new Error('A pipeline with no stages passed the stage rules.');
  }
  const stages: readonly [Stage, ...Stage[]] = [first, ...rest];
  return ok({ version: 1, stages });
}

/** The UTF-8 length of `text`, counted without encoding it. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    bytes += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/**
 * Reads the text of a pipeline file (`.crewboard/pipeline.json`). Text over 64 KiB is refused
 * before it is parsed: the file comes from a repository, which is untrusted.
 */
export function parsePipelineFile(text: string): PipelineResult {
  // Each UTF-16 unit is at least one UTF-8 byte, so a string this long is over without counting.
  if (text.length > maxPipelineFileBytes || utf8Length(text) > maxPipelineFileBytes) {
    return err([
      {
        path: '',
        message: `A pipeline file must be at most ${String(maxPipelineFileBytes / 1024)} KiB.`,
      },
    ]);
  }
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    return err([{ path: '', message: 'A pipeline file must be valid JSON.' }]);
  }
  return validatePipelineSpec(input);
}
