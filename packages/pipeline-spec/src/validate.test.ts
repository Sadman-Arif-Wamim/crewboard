import { describe, expect, it } from 'vitest';
import { checkedPipeline, defaultPipeline, defaultPipelineFile } from './default-pipeline.ts';
import {
  maxPipelineFileBytes,
  maxStages,
  maxTestCommandArgumentLength,
  maxTestCommandArguments,
  pipelineSpecPath,
} from './spec.ts';
import { parsePipelineFile, validatePipelineSpec, type PipelineProblem } from './validate.ts';

const retry = {
  max_attempts: 3,
  initial_interval_seconds: 10,
  backoff_coefficient: 2,
  max_interval_seconds: 300,
};

function anAgent(name: string, fields: Record<string, unknown> = {}) {
  return { name, kind: 'agent', timeout_minutes: 60, retry, ...fields };
}
function aHuman(name: string, fields: Record<string, unknown> = {}) {
  return { name, kind: 'human', timeout_minutes: 10_080, ...fields };
}
function aMerge(name = 'merge', fields: Record<string, unknown> = {}) {
  return { name, kind: 'merge', timeout_minutes: 30, retry, ...fields };
}

/** A valid pipeline with these stages. */
function aPipeline(...stages: unknown[]) {
  return { version: 1, stages };
}

function refused(problems: readonly PipelineProblem[]) {
  return { ok: false, error: problems };
}

function problemsOf(input: unknown): readonly PipelineProblem[] {
  const result = validatePipelineSpec(input);
  if (result.ok) {
    throw new Error('Expected the pipeline to be refused.');
  }
  return result.error;
}

describe('validatePipelineSpec', () => {
  it('reads a valid pipeline into the domain’s words', () => {
    const result = validatePipelineSpec(
      aPipeline(
        anAgent('build', {
          setup_command: ['npm', 'ci', '--ignore-scripts'],
          test_command: ['node', '--test'],
        }),
        aHuman('review'),
        aMerge(),
      ),
    );
    expect(result).toEqual({
      ok: true,
      value: {
        version: 1,
        stages: [
          {
            kind: 'agent',
            name: 'build',
            timeoutMinutes: 60,
            retry: {
              maxAttempts: 3,
              initialIntervalSeconds: 10,
              backoffCoefficient: 2,
              maxIntervalSeconds: 300,
            },
            setupCommand: ['npm', 'ci', '--ignore-scripts'],
            testCommand: ['node', '--test'],
          },
          { kind: 'human', name: 'review', timeoutMinutes: 10_080 },
          {
            kind: 'merge',
            name: 'merge',
            timeoutMinutes: 30,
            retry: {
              maxAttempts: 3,
              initialIntervalSeconds: 10,
              backoffCoefficient: 2,
              maxIntervalSeconds: 300,
            },
          },
        ],
      },
    });
  });

  it('accepts an agent stage without a test command, and a pipeline without a merge stage', () => {
    const result = validatePipelineSpec(aPipeline(anAgent('build'), aHuman('review')));
    expect(result.ok && result.value.stages[0]).toEqual(
      expect.objectContaining({ kind: 'agent', setupCommand: undefined, testCommand: undefined }),
    );
  });

  it('accepts the limits themselves', () => {
    const stages = [
      ...Array.from({ length: maxStages - 2 }, (_, index) =>
        anAgent(`a${String(index)}`, {
          timeout_minutes: index === 0 ? 1 : 43_200,
          retry: {
            max_attempts: index === 0 ? 1 : 10,
            initial_interval_seconds: index === 0 ? 1 : 3_600,
            backoff_coefficient: index === 0 ? 1 : 10,
            max_interval_seconds: index === 0 ? 1 : 86_400,
          },
          test_command: Array.from({ length: maxTestCommandArguments }, () =>
            'x'.repeat(maxTestCommandArgumentLength),
          ),
        }),
      ),
      aHuman('b'.repeat(32)),
      aMerge('m'),
    ];
    expect(validatePipelineSpec(aPipeline(...stages)).ok).toBe(true);
  });

  it('refuses what is not a pipeline object', () => {
    for (const input of [null, [], 'pipeline', 3]) {
      expect(problemsOf(input)).toEqual([
        { path: '', message: 'A pipeline must be a JSON object.' },
      ]);
    }
  });

  it('needs version 1 and a list of stages', () => {
    expect(problemsOf({ version: 2, stages: 'build' })).toEqual([
      { path: 'version', message: 'version must be 1.' },
      { path: 'stages', message: 'stages must be a list.' },
    ]);
  });

  it('names each unknown field, at its path', () => {
    expect(
      problemsOf({
        ...aPipeline(anAgent('build', { timeout: 5 }), aHuman('review')),
        owner: 'someone',
      }),
    ).toEqual([
      { path: 'stages[0].timeout', message: 'A pipeline file has no field named "timeout".' },
      { path: 'owner', message: 'A pipeline file has no field named "owner".' },
    ]);
  });

  it('needs at least one stage and at most the limit', () => {
    expect(problemsOf(aPipeline())).toEqual([
      { path: 'stages', message: 'A pipeline needs at least one stage.' },
    ]);
    const tooMany = Array.from({ length: maxStages }, (_, index) => anAgent(`a${String(index)}`));
    expect(problemsOf(aPipeline(...tooMany, aHuman('review')))).toEqual([
      { path: 'stages', message: `A pipeline has at most ${String(maxStages)} stages.` },
    ]);
  });

  it('checks each stage even when there are too many', () => {
    const tooMany = Array.from({ length: maxStages }, (_, index) =>
      anAgent(`a${String(index)}`, index === 3 ? { timeout_minutes: 0 } : {}),
    );
    expect(problemsOf(aPipeline(...tooMany, aHuman('review')))).toEqual([
      {
        path: 'stages[3].timeout_minutes',
        message: 'timeout_minutes must be a whole number from 1 to 43200.',
      },
      { path: 'stages', message: `A pipeline has at most ${String(maxStages)} stages.` },
    ]);
  });

  it('refuses an unknown kind', () => {
    expect(
      problemsOf(
        aPipeline({ name: 'deploy', kind: 'deploy', timeout_minutes: 5 }, aHuman('review')),
      ),
    ).toEqual([{ path: 'stages[0].kind', message: 'kind must be one of agent, human or merge.' }]);
  });

  it('refuses a stage name that is not lowercase letters, digits and hyphens, or too long', () => {
    const message =
      'name must be 1 to 32 lowercase letters, digits and hyphens, starting with a letter.';
    for (const name of ['', 'Build', '1st', '-qa', 'run tests', 'b'.repeat(33)]) {
      expect(problemsOf(aPipeline(anAgent(name), aHuman('review'))), name).toEqual([
        { path: 'stages[0].name', message },
      ]);
    }
    expect(problemsOf(aPipeline(anAgent('build', { name: 7 }), aHuman('review')))).toEqual([
      { path: 'stages[0].name', message: 'name must be text.' },
    ]);
  });

  it('refuses a timeout outside 1 minute to 30 days, or not whole', () => {
    for (const timeout of [0, 43_201, 1.5, '60', null]) {
      expect(
        problemsOf(aPipeline(anAgent('build', { timeout_minutes: timeout }), aHuman('review'))),
      ).toEqual([
        {
          path: 'stages[0].timeout_minutes',
          message: 'timeout_minutes must be a whole number from 1 to 43200.',
        },
      ]);
    }
    expect(problemsOf(aPipeline(aHuman('review', { timeout_minutes: undefined })))).toEqual([
      {
        path: 'stages[0].timeout_minutes',
        message: 'timeout_minutes must be a whole number from 1 to 43200.',
      },
    ]);
  });

  it('needs a retry policy on agent and merge stages', () => {
    const noRetry = { retry: undefined };
    expect(
      problemsOf(aPipeline(anAgent('build', noRetry), aHuman('review'), aMerge('merge', noRetry))),
    ).toEqual([
      { path: 'stages[0].retry', message: 'retry must be an object.' },
      { path: 'stages[2].retry', message: 'retry must be an object.' },
    ]);
  });

  it('refuses a retry policy on a human stage', () => {
    expect(problemsOf(aPipeline(aHuman('review', { retry })))).toEqual([
      {
        path: 'stages[0].retry',
        message:
          'A human stage has no retry: a decision is not retried, and its timeout is the deadline.',
      },
    ]);
  });

  it('checks every field of a retry policy at once', () => {
    expect(
      problemsOf(
        aPipeline(
          anAgent('build', {
            retry: {
              max_attempts: 11,
              initial_interval_seconds: 0,
              backoff_coefficient: 0.5,
              max_interval_seconds: 86_401,
            },
          }),
          aHuman('review'),
        ),
      ),
    ).toEqual([
      {
        path: 'stages[0].retry.max_attempts',
        message: 'max_attempts must be a whole number from 1 to 10.',
      },
      {
        path: 'stages[0].retry.initial_interval_seconds',
        message: 'initial_interval_seconds must be a whole number from 1 to 3600.',
      },
      {
        path: 'stages[0].retry.backoff_coefficient',
        message: 'backoff_coefficient must be from 1 to 10.',
      },
      {
        path: 'stages[0].retry.max_interval_seconds',
        message: 'max_interval_seconds must be a whole number from 1 to 86400.',
      },
    ]);
  });

  it('refuses a backoff coefficient above the limit, or not a number', () => {
    for (const [coefficient, message] of [
      [10.5, 'backoff_coefficient must be from 1 to 10.'],
      ['2', 'backoff_coefficient must be a number.'],
    ] as const) {
      expect(
        problemsOf(
          aPipeline(
            anAgent('build', { retry: { ...retry, backoff_coefficient: coefficient } }),
            aHuman('review'),
          ),
        ),
      ).toEqual([{ path: 'stages[0].retry.backoff_coefficient', message }]);
    }
  });

  it('needs the longest wait to be at least the first', () => {
    expect(
      problemsOf(
        aPipeline(
          anAgent('build', {
            retry: { ...retry, initial_interval_seconds: 60, max_interval_seconds: 59 },
          }),
          aHuman('review'),
        ),
      ),
    ).toEqual([
      {
        path: 'stages[0].retry.max_interval_seconds',
        message: 'max_interval_seconds must be at least initial_interval_seconds.',
      },
    ]);
    expect(
      validatePipelineSpec(
        aPipeline(
          anAgent('build', {
            retry: { ...retry, initial_interval_seconds: 60, max_interval_seconds: 60 },
          }),
          aHuman('review'),
        ),
      ).ok,
    ).toBe(true);
  });

  it('limits the test command: 1 to 32 arguments, each 1 to 1,024 characters, no NUL', () => {
    const at = (testCommand: unknown) =>
      problemsOf(aPipeline(anAgent('build', { test_command: testCommand }), aHuman('review')));
    expect(at([])).toEqual([
      {
        path: 'stages[0].test_command',
        message: 'test_command needs at least the program to run.',
      },
    ]);
    expect(at(Array.from({ length: maxTestCommandArguments + 1 }, () => 'x'))).toEqual([
      { path: 'stages[0].test_command', message: 'test_command has at most 32 arguments.' },
    ]);
    expect(at('npm test')).toEqual([
      { path: 'stages[0].test_command', message: 'test_command must be a list of arguments.' },
    ]);
    expect(at(['npm', '', 'x'.repeat(maxTestCommandArgumentLength + 1), 'a\0b', 3])).toEqual([
      { path: 'stages[0].test_command[1]', message: 'An argument must not be empty.' },
      {
        path: 'stages[0].test_command[2]',
        message: 'An argument must be at most 1024 characters.',
      },
      {
        path: 'stages[0].test_command[3]',
        message: 'An argument must not contain a NUL character.',
      },
      { path: 'stages[0].test_command[4]', message: 'Each argument must be text.' },
    ]);
  });

  it('limits the setup command as it does the test command, and names it', () => {
    const at = (command: unknown) =>
      problemsOf(aPipeline(anAgent('build', { setup_command: command }), aHuman('review')));
    const path = 'stages[0].setup_command';
    expect(at([])).toEqual([{ path, message: 'setup_command needs at least the program to run.' }]);
    expect(at(Array.from({ length: maxTestCommandArguments + 1 }, () => 'x'))).toEqual([
      { path, message: 'setup_command has at most 32 arguments.' },
    ]);
    expect(at('npm ci')).toEqual([{ path, message: 'setup_command must be a list of arguments.' }]);
    expect(at(['npm', 'a\0b'])).toEqual([
      { path: `${path}[1]`, message: 'An argument must not contain a NUL character.' },
    ]);
    expect(problemsOf(aPipeline(aHuman('review', { setup_command: ['npm', 'ci'] })))).toEqual([
      { path, message: 'A pipeline file has no field named "setup_command".' },
    ]);
  });

  it('refuses a test command on a human or merge stage', () => {
    expect(
      problemsOf(
        aPipeline(
          aHuman('review', { test_command: ['npm'] }),
          aMerge('merge', { test_command: ['npm'] }),
        ),
      ),
    ).toEqual([
      {
        path: 'stages[0].test_command',
        message: 'A pipeline file has no field named "test_command".',
      },
      {
        path: 'stages[1].test_command',
        message: 'A pipeline file has no field named "test_command".',
      },
    ]);
  });

  it('refuses two stages with one name, at the second', () => {
    expect(
      problemsOf(aPipeline(anAgent('build'), anAgent('qa'), anAgent('build'), aHuman('review'))),
    ).toEqual([{ path: 'stages[2].name', message: 'Another stage is already named "build".' }]);
  });

  it('allows at most one merge stage, and only last', () => {
    expect(problemsOf(aPipeline(aHuman('review'), aMerge('first'), aMerge('second')))).toEqual([
      { path: 'stages[2].kind', message: 'A pipeline has at most one merge stage.' },
      { path: 'stages[1].kind', message: 'The merge stage must be the last stage.' },
    ]);
    expect(problemsOf(aPipeline(aHuman('review'), aMerge(), anAgent('after')))).toEqual([
      { path: 'stages[1].kind', message: 'The merge stage must be the last stage.' },
    ]);
  });

  it('needs a human stage before a merge stage (architecture rule 10)', () => {
    const message =
      'A merge stage needs a human stage before it: people decide what is merged (architecture rule 10).';
    expect(problemsOf(aPipeline(anAgent('build'), aMerge()))).toEqual([
      { path: 'stages[1].kind', message },
    ]);
    expect(problemsOf(aPipeline(aMerge()))).toEqual([{ path: 'stages[0].kind', message }]);
    // A human stage after the merge does not count.
    expect(problemsOf(aPipeline(anAgent('build'), aMerge(), aHuman('review')))).toEqual([
      { path: 'stages[1].kind', message: 'The merge stage must be the last stage.' },
      { path: 'stages[1].kind', message },
    ]);
  });

  it('needs a human stage even when nothing is merged (architecture rule 10)', () => {
    const problem = {
      path: 'stages',
      message:
        'A pipeline needs a human stage: a ticket is done only when a person approves it (architecture rule 10).',
    };
    expect(problemsOf(aPipeline(anAgent('build'), anAgent('qa')))).toEqual([problem]);
    expect(validatePipelineSpec(aPipeline(anAgent('build'), aHuman('review'))).ok).toBe(true);
  });

  it('reports the rules between stages even when stages have problems of their own', () => {
    expect(
      problemsOf(aPipeline(anAgent('build', { timeout_minutes: 0 }), anAgent('build'), aMerge())),
    ).toEqual([
      {
        path: 'stages[0].timeout_minutes',
        message: 'timeout_minutes must be a whole number from 1 to 43200.',
      },
      { path: 'stages[1].name', message: 'Another stage is already named "build".' },
      {
        path: 'stages[2].kind',
        message:
          'A merge stage needs a human stage before it: people decide what is merged (architecture rule 10).',
      },
    ]);
  });

  it('compares only names that are text, and reads no name from a stage that is not an object', () => {
    const unnamed = anAgent('build', { name: undefined });
    expect(
      problemsOf(
        aPipeline(
          unnamed,
          unnamed,
          anAgent('x', { name: 7 }),
          anAgent('y', { name: 7 }),
          null,
          aHuman('review'),
        ),
      ),
    ).toEqual([
      { path: 'stages[0].name', message: 'name must be text.' },
      { path: 'stages[1].name', message: 'name must be text.' },
      { path: 'stages[2].name', message: 'name must be text.' },
      { path: 'stages[3].name', message: 'name must be text.' },
      { path: 'stages[4]', message: 'kind must be one of agent, human or merge.' },
    ]);
  });

  it('ignores stages it cannot read when checking the rules between them', () => {
    expect(problemsOf(aPipeline('build', aHuman('review'), aMerge()))).toEqual([
      { path: 'stages[0]', message: 'kind must be one of agent, human or merge.' },
    ]);
  });
});

describe('parsePipelineFile', () => {
  it('reads the text of a valid file', () => {
    expect(parsePipelineFile(JSON.stringify(defaultPipelineFile))).toEqual({
      ok: true,
      value: defaultPipeline,
    });
  });

  it('refuses text that is not JSON', () => {
    expect(parsePipelineFile('{ "version": 1,')).toEqual({
      ok: false,
      error: [{ path: '', message: 'A pipeline file must be valid JSON.' }],
    });
  });

  it('refuses a file over 64 KiB before parsing it, counting UTF-8 bytes', () => {
    const tooLong = {
      ok: false,
      error: [{ path: '', message: 'A pipeline file must be at most 64 KiB.' }],
    };
    expect(parsePipelineFile(' '.repeat(maxPipelineFileBytes + 1))).toEqual(tooLong);
    // Under the limit in UTF-16 units, over it in bytes: é is 2 bytes, 😀 is 4, ✓ is 3.
    for (const [character, bytes] of [
      ['é', 2],
      ['✓', 3],
      ['😀', 4],
    ] as const) {
      const over = character.repeat(Math.floor(maxPipelineFileBytes / bytes) + 1);
      expect(parsePipelineFile(over), character).toEqual(tooLong);
      const at = `"${character.repeat(Math.floor((maxPipelineFileBytes - 2) / bytes))}"`;
      expect(parsePipelineFile(at), character).toEqual({
        ok: false,
        error: [{ path: '', message: 'A pipeline must be a JSON object.' }],
      });
    }
  });

  it('counts each character at the width UTF-8 gives it', () => {
    // The first character of each width: U+0080 is 2 bytes, U+0800 is 3, U+10000 is 4.
    for (const [character, bytes] of [
      ['\u007f', 1],
      ['\u0080', 2],
      ['\u07ff', 2],
      ['\u0800', 3],
      ['\uffff', 3],
      ['\u{10000}', 4],
    ] as const) {
      const count = Math.floor((maxPipelineFileBytes - 2) / bytes);
      const fits = `"${character.repeat(count)}"`;
      expect(parsePipelineFile(fits), character).toEqual(
        refused([{ path: '', message: 'A pipeline must be a JSON object.' }]),
      );
      const over = `"${character.repeat(count + 1)}"`;
      const overBy = 2 + (count + 1) * bytes - maxPipelineFileBytes;
      expect(parsePipelineFile(over), `${character} over by ${String(overBy)}`).toEqual(
        refused([{ path: '', message: 'A pipeline file must be at most 64 KiB.' }]),
      );
    }
  });

  it('accepts a file of exactly 64 KiB', () => {
    const text = JSON.stringify(defaultPipelineFile);
    const padded = text + ' '.repeat(maxPipelineFileBytes - text.length);
    expect(parsePipelineFile(padded).ok).toBe(true);
  });

  it('names where the file lives in a repository', () => {
    expect(pipelineSpecPath).toBe('.crewboard/pipeline.json');
  });
});

describe('checkedPipeline', () => {
  it('throws with every problem when the default breaks the rules', () => {
    expect(() => checkedPipeline({ version: 2, stages: [anAgent('build'), aMerge()] })).toThrow(
      new Error(
        'The default pipeline breaks its own rules: version: version must be 1. stages[1].kind: A merge stage needs a human stage before it: people decide what is merged (architecture rule 10).',
      ),
    );
    expect(() => checkedPipeline(null)).toThrow(
      new Error('The default pipeline breaks its own rules: A pipeline must be a JSON object.'),
    );
  });
});

describe('defaultPipeline', () => {
  it('builds, checks, waits for review, then merges, with tests after both agents', () => {
    expect(
      defaultPipeline.stages.map((stage) => [stage.name, stage.kind, stage.timeoutMinutes]),
    ).toEqual([
      ['build', 'agent', 60],
      ['qa', 'agent', 60],
      ['review', 'human', 10_080],
      ['merge', 'merge', 30],
    ]);
    // The second too: that agent may correct what it finds, and nothing else would test it.
    for (const stage of defaultPipeline.stages.slice(0, 2)) {
      expect(stage).toEqual(expect.objectContaining({ testCommand: ['npm', 'test'] }));
    }
  });
});
