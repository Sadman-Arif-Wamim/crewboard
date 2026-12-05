import { err, ok, type DomainError, type Result } from '@crewboard/kernel';
import { z } from 'zod';

/** The server's configuration, parsed once from the environment at startup. */
export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  readonly logLevel: LogLevel;
  readonly shutdownTimeoutMs: number;
  /** How long startup keeps retrying an unreachable database before the process exits. */
  readonly databaseStartupTimeoutMs: number;
  /** Contains a password: never log it. */
  readonly databaseUrl: string;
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
  CREWBOARD_HOST: z.string().min(1).default('127.0.0.1'),
  CREWBOARD_PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
  CREWBOARD_LOG_LEVEL: z.enum(logLevels).default('info'),
  CREWBOARD_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  CREWBOARD_DATABASE_URL: z.url({
    protocol: /^postgres(ql)?$/,
    error: 'Expected a postgres:// URL.',
  }),
});

/** Parses the server's `CREWBOARD_*` variables; other variables are ignored. */
export function parseConfig(
  environment: Readonly<Record<string, string | undefined>>,
): Result<ServerConfig, InvalidConfig> {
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
    host: values.CREWBOARD_HOST,
    port: values.CREWBOARD_PORT,
    logLevel: values.CREWBOARD_LOG_LEVEL,
    shutdownTimeoutMs: values.CREWBOARD_SHUTDOWN_TIMEOUT_MS,
    databaseStartupTimeoutMs: values.CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS,
    databaseUrl: values.CREWBOARD_DATABASE_URL,
  });
}
