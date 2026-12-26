import { assertNever, type Brand } from '@crewboard/kernel';
import { z } from 'zod';

/** Where a target repository keeps its pipeline, relative to the repository's root. */
export const pipelineSpecPath = '.crewboard/pipeline.json';

// Limits on a file that comes from a repository, which is untrusted input.
export const maxPipelineFileBytes = 64 * 1024;
export const maxStages = 20;
export const maxStageNameLength = 32;
export const minTimeoutMinutes = 1;
/** 30 days: a human review may wait that long. */
export const maxTimeoutMinutes = 43_200;
export const maxRetryAttempts = 10;
export const maxInitialIntervalSeconds = 3_600;
export const maxIntervalSecondsLimit = 86_400;
export const maxBackoffCoefficient = 10;
/** The same for a stage's test command and its setup command. */
export const maxTestCommandArguments = 32;
export const maxTestCommandArgumentLength = 1_024;

/** A stage's name, unique within its pipeline. */
export type StageName = Brand<string, 'StageName'>;

/** How a failed attempt at an agent or merge stage is tried again. */
export interface RetryPolicy {
  /** Attempts in all, the first included. */
  readonly maxAttempts: number;
  readonly initialIntervalSeconds: number;
  /** Each wait is this many times the one before. */
  readonly backoffCoefficient: number;
  readonly maxIntervalSeconds: number;
}

/**
 * A program and its arguments, run without a shell: repository files are untrusted, so the
 * command is never parsed by one.
 */
export type StageCommand = readonly [string, ...string[]];

/** An agent works on the ticket, and the stage passes when its test command does. */
export interface AgentStage {
  readonly kind: 'agent';
  readonly name: StageName;
  readonly timeoutMinutes: number;
  readonly retry: RetryPolicy;
  /** Makes the workspace ready, such as by installing dependencies (ADR 0054). */
  readonly setupCommand: StageCommand | undefined;
  readonly testCommand: StageCommand | undefined;
}

/** A person decides. Their decision is never retried; the timeout is the deadline. */
export interface HumanStage {
  readonly kind: 'human';
  readonly name: StageName;
  readonly timeoutMinutes: number;
}

/** The ticket's work is merged. */
export interface MergeStage {
  readonly kind: 'merge';
  readonly name: StageName;
  readonly timeoutMinutes: number;
  readonly retry: RetryPolicy;
}

export type Stage = AgentStage | HumanStage | MergeStage;

/** A pipeline: the stages every ticket goes through, in order. */
export interface PipelineSpec {
  readonly version: 1;
  readonly stages: readonly [Stage, ...Stage[]];
}

export const stageKinds = ['agent', 'human', 'merge'] as const;

const stageNamePattern = new RegExp(`^[a-z][a-z0-9-]{0,${String(maxStageNameLength - 1)}}$`);

function wholeNumber(field: string, min: number, max: number) {
  const error = `${field} must be a whole number from ${String(min)} to ${String(max)}.`;
  return z.int({ error }).min(min, { error }).max(max, { error });
}

const stageName = z.string({ error: 'name must be text.' }).regex(stageNamePattern, {
  error: `name must be 1 to ${String(maxStageNameLength)} lowercase letters, digits and hyphens, starting with a letter.`,
});

const timeoutMinutes = wholeNumber('timeout_minutes', minTimeoutMinutes, maxTimeoutMinutes);

const retry = z
  .strictObject(
    {
      max_attempts: wholeNumber('max_attempts', 1, maxRetryAttempts),
      initial_interval_seconds: wholeNumber(
        'initial_interval_seconds',
        1,
        maxInitialIntervalSeconds,
      ),
      backoff_coefficient: z
        .number({ error: 'backoff_coefficient must be a number.' })
        .min(1, {
          error: `backoff_coefficient must be from 1 to ${String(maxBackoffCoefficient)}.`,
        })
        .max(maxBackoffCoefficient, {
          error: `backoff_coefficient must be from 1 to ${String(maxBackoffCoefficient)}.`,
        }),
      max_interval_seconds: wholeNumber('max_interval_seconds', 1, maxIntervalSecondsLimit),
    },
    { error: 'retry must be an object.' },
  )
  .refine((policy) => policy.max_interval_seconds >= policy.initial_interval_seconds, {
    error: 'max_interval_seconds must be at least initial_interval_seconds.',
    path: ['max_interval_seconds'],
  });

const commandArgument = z
  .string({ error: 'Each argument must be text.' })
  .min(1, { error: 'An argument must not be empty.' })
  .max(maxTestCommandArgumentLength, {
    error: `An argument must be at most ${String(maxTestCommandArgumentLength)} characters.`,
  })
  .refine((argument) => !argument.includes('\0'), {
    error: 'An argument must not contain a NUL character.',
  });

const stageCommand = (field: 'setup_command' | 'test_command') =>
  z
    .array(commandArgument, { error: `${field} must be a list of arguments.` })
    .min(1, { error: `${field} needs at least the program to run.` })
    .max(maxTestCommandArguments, {
      error: `${field} has at most ${String(maxTestCommandArguments)} arguments.`,
    });

/** One stage as the file writes it. Strict: a mistyped field is a problem, not ignored. */
const stageFile = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('agent'),
      name: stageName,
      timeout_minutes: timeoutMinutes,
      retry,
      setup_command: stageCommand('setup_command').optional(),
      test_command: stageCommand('test_command').optional(),
    }),
    z.strictObject({
      kind: z.literal('human'),
      name: stageName,
      timeout_minutes: timeoutMinutes,
      retry: z
        .never({
          error:
            'A human stage has no retry: a decision is not retried, and its timeout is the deadline.',
        })
        .optional(),
    }),
    z.strictObject({
      kind: z.literal('merge'),
      name: stageName,
      timeout_minutes: timeoutMinutes,
      retry,
    }),
  ],
  { error: 'kind must be one of agent, human or merge.' },
);

/**
 * A pipeline as the file writes it, checked field by field. The count of stages and the rules
 * between stages are checked apart (validate.ts): Zod drops the stages' own problems once the
 * list breaks a length rule, and skips refinements once a field fails.
 */
export const pipelineFileSchema = z.strictObject(
  {
    version: z.literal(1, { error: 'version must be 1.' }),
    stages: z.array(stageFile, { error: 'stages must be a list.' }),
  },
  { error: 'A pipeline must be a JSON object.' },
);

export type PipelineFile = z.infer<typeof pipelineFileSchema>;
type StageFile = PipelineFile['stages'][number];
type RetryFile = z.infer<typeof retry>;

function retryPolicyOf(policy: RetryFile): RetryPolicy {
  return {
    maxAttempts: policy.max_attempts,
    initialIntervalSeconds: policy.initial_interval_seconds,
    backoffCoefficient: policy.backoff_coefficient,
    maxIntervalSeconds: policy.max_interval_seconds,
  };
}

function commandOf(command: readonly string[] | undefined): StageCommand | undefined {
  const [program, ...rest] = command ?? [];
  return program === undefined ? undefined : [program, ...rest];
}

/** A stage the schema accepted, in the domain's own words. */
export function stageOf(stage: StageFile): Stage {
  // Safe: the schema checked the name against the stage name pattern.
  const name = stage.name as StageName;
  switch (stage.kind) {
    case 'agent':
      return {
        kind: 'agent',
        name,
        timeoutMinutes: stage.timeout_minutes,
        retry: retryPolicyOf(stage.retry),
        setupCommand: commandOf(stage.setup_command),
        testCommand: commandOf(stage.test_command),
      };
    case 'human':
      return { kind: 'human', name, timeoutMinutes: stage.timeout_minutes };
    case 'merge':
      return {
        kind: 'merge',
        name,
        timeoutMinutes: stage.timeout_minutes,
        retry: retryPolicyOf(stage.retry),
      };
    default:
      return assertNever(stage);
  }
}
