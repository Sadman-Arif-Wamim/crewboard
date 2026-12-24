import defaultPipelineFile from './default-pipeline.json' with { type: 'json' };
import type { PipelineSpec } from './spec.ts';
import { validatePipelineSpec, type PipelineProblem } from './validate.ts';

/** Answers the pipeline `file` describes, or throws when it breaks the rules. */
export function checkedPipeline(file: unknown): PipelineSpec {
  const checked = validatePipelineSpec(file);
  if (!checked.ok) {
    const problems = checked.error.map((problem: PipelineProblem) =>
      problem.path === '' ? problem.message : `${problem.path}: ${problem.message}`,
    );
    throw new Error(`The default pipeline breaks its own rules: ${problems.join(' ')}`);
  }
  return checked.value;
}

/**
 * The pipeline a repository gets without a `.crewboard/pipeline.json`: an agent builds and runs
 * the tests, another checks the result and the tests run again, since it may have corrected
 * something, a person reviews it, and then it is merged. It is kept as the file a repository would
 * write, `default-pipeline.json`, which the docs' pipeline reference shows as it is, and checked by
 * the same rules as any file.
 */
export const defaultPipeline: PipelineSpec = checkedPipeline(defaultPipelineFile);

export { defaultPipelineFile };
