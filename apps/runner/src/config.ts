import { isAbsolute } from 'node:path';
import { parseRunnerName, type RunnerName } from '@crewboard/domain';
import { err, ok, OrgId, type DomainError, type Result } from '@crewboard/kernel';
import { z } from 'zod';

/** Where a job's agent and its project's tests run (ADR 0045). */
export type Isolation =
  | {
      readonly kind: 'sandbox';
      /** Where the sandbox's launcher listens. */
      readonly host: string;
      readonly port: number;
      /** The folder both containers mount, where every job's workspace goes. */
      readonly workspace: string;
    }
  /** No sandbox: only the simulated agent runs, and no project's tests. */
  | { readonly kind: 'none' }
  /** The operator chose to run everything on this machine, with nothing to contain it. */
  | { readonly kind: 'unsafe' };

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
  /**
   * The file that lists the engines this runner can start (ADR 0043) and the registries its projects'
   * setup may reach (ADR 0054), an absolute path. Undefined when not set: the runner then offers its
   * built-in simulated agent alone.
   */
  readonly engineFile: string | undefined;
  /**
   * The file that holds secrets for engines (ADR 0046), an absolute path. Undefined when not set:
   * engines then get variables from the runner's environment alone.
   */
  readonly secretsFile: string | undefined;
  readonly isolation: Isolation;
  /** How long an agent may take to answer initialize, and then session/new. */
  readonly agentStartTimeoutMs: number;
  /**
   * How long an agent may send nothing during its turn before it is stopped. Real models think for
   * a long time; the stage's own timeout still applies.
   */
  readonly agentSilenceTimeoutMs: number;
  /** How long a stage's test command may run. */
  readonly testTimeoutMs: number;
  /** How long a project's setup command may run, each time (ADR 0054). */
  readonly setupTimeoutMs: number;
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

/** A setting that engines replaced: refused, so a runner never drops its real agent unnoticed. */
const removedSetting = z
  .string()
  .optional()
  .refine(
    (value) => (value ?? '') === '',
    'This setting was removed. List the agent as an engine in the file CREWBOARD_RUNNER_CONFIG_FILE names.',
  );

const sandboxAddress = /^(?<host>[A-Za-z0-9.-]+):(?<port>\d{1,5})$/;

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
  CREWBOARD_RUNNER_CONFIG_FILE: z
    .string()
    .default('')
    .refine((path) => path === '' || isAbsolute(path), 'Expected an absolute path.'),
  CREWBOARD_RUNNER_SECRETS_FILE: z
    .string()
    .default('')
    .refine((path) => path === '' || isAbsolute(path), 'Expected an absolute path.'),
  CREWBOARD_RUNNER_SANDBOX: z
    .string()
    .default('')
    .refine(
      (address) => address === '' || sandboxAddress.test(address),
      'Expected the host and port of the sandbox’s launcher, such as sandbox:7070.',
    ),
  CREWBOARD_RUNNER_SANDBOX_WORKSPACE: z
    .string()
    .default('/var/lib/crewboard-sandbox/job')
    .refine(isAbsolute, 'Expected an absolute path.'),
  CREWBOARD_RUNNER_UNSAFE_NO_SANDBOX: z.enum(['', 'false', 'true']).default('false'),
  CREWBOARD_RUNNER_AGENT_COMMAND: removedSetting,
  CREWBOARD_RUNNER_AGENT_PASS_ENV: removedSetting,
  CREWBOARD_RUNNER_AGENT_START_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(600_000)
    .default(30_000),
  CREWBOARD_RUNNER_AGENT_SILENCE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(86_400_000)
    .default(600_000),
  CREWBOARD_RUNNER_TEST_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(86_400_000)
    .default(600_000),
  CREWBOARD_RUNNER_SETUP_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(3_600_000)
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
  const address = sandboxAddress.exec(values.CREWBOARD_RUNNER_SANDBOX)?.groups;
  const unsafe = values.CREWBOARD_RUNNER_UNSAFE_NO_SANDBOX === 'true';
  if (address !== undefined && unsafe) {
    return err(
      invalidConfig([
        {
          variable: 'CREWBOARD_RUNNER_UNSAFE_NO_SANDBOX',
          message: 'This runner has a sandbox, CREWBOARD_RUNNER_SANDBOX. Set one or the other.',
        },
      ]),
    );
  }
  const isolation: Isolation =
    address === undefined
      ? { kind: unsafe ? 'unsafe' : 'none' }
      : {
          kind: 'sandbox',
          host: address['host'] ?? '',
          port: Number(address['port']),
          workspace: values.CREWBOARD_RUNNER_SANDBOX_WORKSPACE,
        };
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
    engineFile:
      values.CREWBOARD_RUNNER_CONFIG_FILE === '' ? undefined : values.CREWBOARD_RUNNER_CONFIG_FILE,
    secretsFile:
      values.CREWBOARD_RUNNER_SECRETS_FILE === ''
        ? undefined
        : values.CREWBOARD_RUNNER_SECRETS_FILE,
    isolation,
    agentStartTimeoutMs: values.CREWBOARD_RUNNER_AGENT_START_TIMEOUT_MS,
    agentSilenceTimeoutMs: values.CREWBOARD_RUNNER_AGENT_SILENCE_TIMEOUT_MS,
    testTimeoutMs: values.CREWBOARD_RUNNER_TEST_TIMEOUT_MS,
    setupTimeoutMs: values.CREWBOARD_RUNNER_SETUP_TIMEOUT_MS,
  });
}
