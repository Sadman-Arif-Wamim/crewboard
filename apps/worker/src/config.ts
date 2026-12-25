import { isAbsolute } from 'node:path';
import { parseImportHosts } from '@crewboard/domain';
import { err, ok, type DomainError, type Result } from '@crewboard/kernel';
import { z } from 'zod';

/** The worker's configuration, parsed once from the environment at startup. */
export interface WorkerConfig {
  /** The Temporal frontend, as `host:port`. */
  readonly temporalAddress: string;
  readonly temporalNamespace: string;
  readonly taskQueue: string;
  /**
   * The workflows' bundle, which the image is built with. Undefined when running from source: the
   * worker then bundles them itself as it starts.
   */
  readonly workflowBundlePath: string | undefined;
  readonly logLevel: LogLevel;
  /**
   * How long draining may take once shutdown starts: the outbox dispatcher's batch in flight
   * first, for up to `outbox.drainTimeoutMs`, then in-flight activities, which are cancelled when
   * the rest has passed.
   */
  readonly shutdownTimeoutMs: number;
  /** Where the health check (health.ts) listens. */
  readonly health: { readonly host: string; readonly port: number };
  /** A `postgres://` URL for crewboard_app. It contains a password: never log it. */
  readonly databaseUrl: string;
  /** How long to keep retrying an unreachable database at startup. */
  readonly databaseStartupTimeoutMs: number;
  readonly outbox: {
    /**
     * The wait between dispatcher rounds when no batch came back full. A notification starts a
     * round sooner, so this only bounds the delay when one is missed.
     */
    readonly pollIntervalMs: number;
    /** During shutdown, how long a batch in flight may run before it is aborted. */
    readonly drainTimeoutMs: number;
  };
  /**
   * Jobs that ended more than this many days ago lose their progress entries (ADR 0042). The
   * default is generous: 180 days.
   */
  readonly progressRetentionDays: number;
  readonly repositories: {
    /**
     * The folder that holds every project's bare repository, as `<org_id>/<project_id>.git`
     * (ADR 0025). An absolute path; the worker checks at startup that it can write there.
     */
    readonly dir: string;
    /** The longest one git command may run before it is stopped. */
    readonly gitTimeoutMs: number;
  };
  /** Repositories people import (ADR 0051). */
  readonly imports: {
    /** The most a repository may take, packed. The server refuses larger uploads by the same setting. */
    readonly maxBytes: number;
    /** The longest preparing one import may take. */
    readonly timeoutMs: number;
    /** The hosts repositories may be cloned from, by exact name; none means that is off (ADR 0053). */
    readonly allowedHosts: readonly string[];
  };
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

const mebibyte = 1024 * 1024;

const environmentSchema = z.object({
  CREWBOARD_TEMPORAL_ADDRESS: z
    .string()
    .regex(/^[^\s:/]+:\d{1,5}$/, 'Expected host:port, such as 127.0.0.1:7233.')
    .default('127.0.0.1:7233'),
  CREWBOARD_TEMPORAL_NAMESPACE: z.string().min(1).default('default'),
  CREWBOARD_TEMPORAL_TASK_QUEUE: z.string().min(1).default('crewboard-pipelines'),
  CREWBOARD_WORKFLOW_BUNDLE_PATH: z
    .string()
    .refine(isAbsolute, 'Expected an absolute path, such as /app/workflow-bundle.js.')
    .optional(),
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
  CREWBOARD_OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(5_000),
  CREWBOARD_OUTBOX_DRAIN_TIMEOUT_MS: z.coerce.number().int().positive().default(2_000),
  // No default: a relative or guessed path would mean a different folder on every machine.
  CREWBOARD_REPOS_DIR: z
    .string()
    .refine(isAbsolute, 'Expected an absolute path, such as /var/lib/crewboard/repos.'),
  CREWBOARD_GIT_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  // Below the 1 GiB a runner fetches by default, with room for the project's own work to grow.
  CREWBOARD_IMPORT_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(mebibyte)
    .max(768 * mebibyte)
    .default(512 * mebibyte),
  CREWBOARD_IMPORT_TIMEOUT_MS: z.coerce.number().int().min(60_000).max(3_600_000).default(600_000),
  // The hosts repositories may be cloned from, by exact name (ADR 0053). Empty turns that off. The
  // server checks them too, so give both the same value.
  CREWBOARD_IMPORT_ALLOWED_HOSTS: z
    .string()
    .default('')
    .transform((list, context) => {
      const hosts = parseImportHosts(list);
      if (!hosts.ok) {
        context.addIssue({ code: 'custom', message: hosts.error.message });
        return z.NEVER;
      }
      return hosts.value;
    }),
  // At least 2: the database never deletes the progress of a job that ended within the last day.
  CREWBOARD_PROGRESS_RETENTION_DAYS: z.coerce.number().int().min(2).max(36_500).default(180),
});

// The drain is part of the shutdown timeout, and the activities need some of it too.
const checkedSchema = environmentSchema.refine(
  (values) => values.CREWBOARD_OUTBOX_DRAIN_TIMEOUT_MS < values.CREWBOARD_SHUTDOWN_TIMEOUT_MS,
  {
    path: ['CREWBOARD_OUTBOX_DRAIN_TIMEOUT_MS'],
    error: 'Expected less than CREWBOARD_SHUTDOWN_TIMEOUT_MS, which the drain is part of.',
  },
);

/** Parses the worker's `CREWBOARD_*` variables; other variables are ignored. */
export function parseConfig(
  environment: Readonly<Record<string, string | undefined>>,
): Result<WorkerConfig, InvalidConfig> {
  const parsed = checkedSchema.safeParse(environment);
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
    workflowBundlePath: values.CREWBOARD_WORKFLOW_BUNDLE_PATH,
    logLevel: values.CREWBOARD_LOG_LEVEL,
    shutdownTimeoutMs: values.CREWBOARD_SHUTDOWN_TIMEOUT_MS,
    health: {
      host: values.CREWBOARD_WORKER_HEALTH_HOST,
      port: values.CREWBOARD_WORKER_HEALTH_PORT,
    },
    databaseUrl: values.CREWBOARD_DATABASE_URL,
    databaseStartupTimeoutMs: values.CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS,
    outbox: {
      pollIntervalMs: values.CREWBOARD_OUTBOX_POLL_INTERVAL_MS,
      drainTimeoutMs: values.CREWBOARD_OUTBOX_DRAIN_TIMEOUT_MS,
    },
    progressRetentionDays: values.CREWBOARD_PROGRESS_RETENTION_DAYS,
    repositories: {
      dir: values.CREWBOARD_REPOS_DIR,
      gitTimeoutMs: values.CREWBOARD_GIT_TIMEOUT_MS,
    },
    imports: {
      maxBytes: values.CREWBOARD_IMPORT_MAX_BYTES,
      timeoutMs: values.CREWBOARD_IMPORT_TIMEOUT_MS,
      allowedHosts: values.CREWBOARD_IMPORT_ALLOWED_HOSTS,
    },
  });
}
