import { isAbsolute } from 'node:path';
import { parseRunnerName, type RunnerName } from '@crewboard/domain';
import { err, ok, OrgId, type DomainError, type Result } from '@crewboard/kernel';
import { z } from 'zod';

/** The runner's configuration, parsed once from the environment at startup. */
export interface RunnerConfig {
  /** Where the crewboard API is served, such as `https://crewboard.example`. */
  readonly serverUrl: string;
  /** The organization the runner pairs with and works for. */
  readonly orgId: OrgId;
  /**
   * What the runner calls itself when it asks to pair: a name from configuration, never the
   * machine's host name, which would tell the organization more than it needs.
   */
  readonly name: RunnerName;
  /**
   * The runner's own folder, an absolute path, where it keeps its credential, its cache of each
   * project's repository, and each job's workspace.
   */
  readonly dataDir: string;
  /** The largest repository bundle the runner downloads; a job whose repository is larger fails. */
  readonly maxBundleBytes: number;
  readonly logLevel: LogLevel;
  /** How long shutdown may take: the job in flight finishes or is released within it. */
  readonly shutdownTimeoutMs: number;
  readonly claims: {
    /** The wait between claims when no job is waiting, before jitter. */
    readonly idlePollMs: number;
    /** The longest wait between claims after failures, before jitter. */
    readonly maxBackoffMs: number;
  };
  readonly agent: {
    /**
     * The agent's executable and arguments, started without a shell in each job's workspace.
     * Undefined when not set: the runner then uses its built-in simulated agent, and says so.
     */
    readonly command: readonly [string, ...string[]] | undefined;
    /** Host variables the agent gets besides the base ones, such as its own API key's. */
    readonly passEnv: readonly string[];
    /** How long the agent may take to answer initialize, and then session/new. */
    readonly startTimeoutMs: number;
  };
  /** How long a stage's test command may run. */
  readonly testTimeoutMs: number;
}

const logLevels = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof logLevels)[number];

/** One environment variable that is missing or invalid. The value itself is never included. */
export interface ConfigIssue {
  readonly variable: string;
  readonly message: string;
}

export interface InvalidConfig extends DomainError<'InvalidConfig'> {
  readonly issues: readonly ConfigIssue[];
}

const variableName = /^[A-Za-z_][A-Za-z0-9_]*$/;

const agentCommand = z
  .string()
  .transform((value, context) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = undefined;
    }
    const command = z.array(z.string().min(1)).min(1).safeParse(parsed);
    const [program, ...rest] = command.success ? command.data : [];
    if (program === undefined) {
      context.addIssue({
        code: 'custom',
        message:
          'Expected a JSON array of the program and its arguments, such as ["/usr/local/bin/my-agent","--acp"].',
      });
      return z.NEVER;
    }
    return [program, ...rest] as const;
  })
  .optional();

const passEnv = z
  .string()
  .default('')
  .transform((value, context) => {
    const names = value
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name !== '');
    for (const name of names) {
      if (!variableName.test(name)) {
        context.addIssue({ code: 'custom', message: `${name} is not a variable name.` });
        return z.NEVER;
      }
      if (name.toUpperCase().startsWith('CREWBOARD_')) {
        context.addIssue({
          code: 'custom',
          message: `${name} is the runner's own variable; the agent never gets those.`,
        });
        return z.NEVER;
      }
    }
    return names;
  });

const environmentSchema = z.object({
  CREWBOARD_RUNNER_SERVER_URL: z.url({
    protocol: /^https?$/,
    error: 'Expected the http:// or https:// address of the crewboard server.',
  }),
  CREWBOARD_RUNNER_ORG_ID: z
    .string({ error: 'Expected the ID of the organization to pair with, from the Agents page.' })
    .transform((value, context) => {
      const orgId = OrgId.parse(value);
      if (!orgId.ok) {
        context.addIssue({ code: 'custom', message: 'Expected an organization ID, a UUIDv7.' });
        return z.NEVER;
      }
      return orgId.value;
    }),
  CREWBOARD_RUNNER_NAME: z
    .string()
    .default('runner-1')
    .transform((value, context) => {
      const name = parseRunnerName(value);
      if (!name.ok) {
        context.addIssue({ code: 'custom', message: name.error.message });
        return z.NEVER;
      }
      return name.value;
    }),
  CREWBOARD_RUNNER_DATA_DIR: z
    .string({ error: 'Expected the absolute path of the runner’s own data folder.' })
    .refine(isAbsolute, 'Expected an absolute path.'),
  CREWBOARD_LOG_LEVEL: z.enum(logLevels).default('info'),
  CREWBOARD_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  CREWBOARD_RUNNER_IDLE_POLL_MS: z.coerce.number().int().min(100).default(5_000),
  CREWBOARD_RUNNER_MAX_BACKOFF_MS: z.coerce.number().int().min(1_000).default(60_000),
  CREWBOARD_RUNNER_MAX_BUNDLE_BYTES: z.coerce
    .number()
    .int()
    .min(1_048_576, 'Expected at least 1 MiB, 1048576.')
    .default(1_073_741_824),
  CREWBOARD_RUNNER_AGENT_COMMAND: agentCommand,
  CREWBOARD_RUNNER_AGENT_PASS_ENV: passEnv,
  CREWBOARD_RUNNER_AGENT_START_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(600_000)
    .default(30_000),
  CREWBOARD_RUNNER_TEST_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(86_400_000)
    .default(600_000),
});

function invalidConfig(issues: readonly ConfigIssue[]): InvalidConfig {
  return {
    code: 'InvalidConfig',
    message: `Invalid configuration: ${issues.map((issue) => `${issue.variable}: ${issue.message}`).join('; ')}`,
    issues,
  };
}

/** Parses the runner's `CREWBOARD_*` variables; other variables are ignored. */
export function parseConfig(
  environment: Readonly<Record<string, string | undefined>>,
): Result<RunnerConfig, InvalidConfig> {
  const parsed = environmentSchema.safeParse(environment);
  if (!parsed.success) {
    return err(
      invalidConfig(
        parsed.error.issues.map((issue) => ({
          variable: String(issue.path[0] ?? '(environment)'),
          message: issue.message,
        })),
      ),
    );
  }
  const values = parsed.data;
  return ok({
    serverUrl: values.CREWBOARD_RUNNER_SERVER_URL.replace(/\/+$/, ''),
    orgId: values.CREWBOARD_RUNNER_ORG_ID,
    name: values.CREWBOARD_RUNNER_NAME,
    dataDir: values.CREWBOARD_RUNNER_DATA_DIR,
    maxBundleBytes: values.CREWBOARD_RUNNER_MAX_BUNDLE_BYTES,
    logLevel: values.CREWBOARD_LOG_LEVEL,
    shutdownTimeoutMs: values.CREWBOARD_SHUTDOWN_TIMEOUT_MS,
    claims: {
      idlePollMs: values.CREWBOARD_RUNNER_IDLE_POLL_MS,
      maxBackoffMs: values.CREWBOARD_RUNNER_MAX_BACKOFF_MS,
    },
    agent: {
      command: values.CREWBOARD_RUNNER_AGENT_COMMAND,
      passEnv: values.CREWBOARD_RUNNER_AGENT_PASS_ENV,
      startTimeoutMs: values.CREWBOARD_RUNNER_AGENT_START_TIMEOUT_MS,
    },
    testTimeoutMs: values.CREWBOARD_RUNNER_TEST_TIMEOUT_MS,
  });
}
