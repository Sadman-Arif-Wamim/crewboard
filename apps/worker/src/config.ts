import { err, ok, type DomainError, type Result } from '@crewboard/kernel';
import { z } from 'zod';

/** The worker's configuration, parsed once from the environment at startup. */
export interface WorkerConfig {
  /** The Temporal frontend, as `host:port`. */
  readonly temporalAddress: string;
  readonly temporalNamespace: string;
  readonly taskQueue: string;
  readonly logLevel: LogLevel;
  /** How long in-flight activities may run after shutdown starts before they are cancelled. */
  readonly shutdownTimeoutMs: number;
  /** Where the health check (health.ts) listens. */
  readonly health: { readonly host: string; readonly port: number };
  /** A `postgres://` URL for crewboard_app. It contains a password: never log it. */
  readonly databaseUrl: string;
  /** How long to keep retrying an unreachable database at startup. */
  readonly databaseStartupTimeoutMs: number;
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

const environmentSchema = z.object({
  CREWBOARD_TEMPORAL_ADDRESS: z
    .string()
    .regex(/^[^\s:/]+:\d{1,5}$/, 'Expected host:port, such as 127.0.0.1:7233.')
    .default('127.0.0.1:7233'),
  CREWBOARD_TEMPORAL_NAMESPACE: z.string().min(1).default('default'),
  CREWBOARD_TEMPORAL_TASK_QUEUE: z.string().min(1).default('crewboard-pipelines'),
  CREWBOARD_LOG_LEVEL: z.enum(logLevels).default('info'),
  CREWBOARD_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  CREWBOARD_WORKER_HEALTH_HOST: z.string().min(1).default('127.0.0.1'),
  // 0 lets the operating system pick a free port, as tests do; the log line names it.
  CREWBOARD_WORKER_HEALTH_PORT: z.coerce.number().int().min(0).max(65_535).default(8081),
  CREWBOARD_DATABASE_URL: z.url({
    protocol: /^postgres(ql)?$/,
    error: 'Expected a postgres:// URL.',
  }),
  CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
});

/** Parses the worker's `CREWBOARD_*` variables; other variables are ignored. */
export function parseConfig(
  environment: Readonly<Record<string, string | undefined>>,
): Result<WorkerConfig, InvalidConfig> {
  const parsed = environmentSchema.safeParse(environment);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      variable: String(issue.path[0] ?? '(environment)'),
      message: issue.message,
    }));
    return err({
      code: 'InvalidConfig',
      message: `Invalid configuration: ${issues.map((issue) => `${issue.variable}: ${issue.message}`).join('; ')}`,
      issues,
    });
  }
  const values = parsed.data;
  return ok({
    temporalAddress: values.CREWBOARD_TEMPORAL_ADDRESS,
    temporalNamespace: values.CREWBOARD_TEMPORAL_NAMESPACE,
    taskQueue: values.CREWBOARD_TEMPORAL_TASK_QUEUE,
    logLevel: values.CREWBOARD_LOG_LEVEL,
    shutdownTimeoutMs: values.CREWBOARD_SHUTDOWN_TIMEOUT_MS,
    health: {
      host: values.CREWBOARD_WORKER_HEALTH_HOST,
      port: values.CREWBOARD_WORKER_HEALTH_PORT,
    },
    databaseUrl: values.CREWBOARD_DATABASE_URL,
    databaseStartupTimeoutMs: values.CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS,
  });
}
