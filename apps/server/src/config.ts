import { createPrivateKey, type KeyObject } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  parseCapabilityLifetime,
  parseImportHosts,
  parseLeaseDuration,
  type CapabilityLifetimeMs,
  type LeaseDurationMs,
} from '@crewboard/domain';
import { err, ok, type DomainError, type Result } from '@crewboard/kernel';
import { z } from 'zod';
import { isAddressOrCidr } from './http/client-ip.ts';
import type { BundleLimits } from './repositories/bundles.ts';
import type { DiffLimits } from './repositories/run-diffs.ts';

/** The server's configuration, parsed once from the environment at startup. */
export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  readonly logLevel: LogLevel;
  readonly shutdownTimeoutMs: number;
  /** How long a request may run before its I/O is aborted and it is answered with 503. */
  readonly requestTimeoutMs: number;
  /** How long startup keeps retrying an unreachable database before the process exits. */
  readonly databaseStartupTimeoutMs: number;
  /** Contains a password: never log it. */
  readonly databaseUrl: string;
  /** How many connections the server's pool may open at once. */
  readonly databasePoolSize: number;
  readonly webAuthn: WebAuthnConfig;
  /** Addresses and CIDR ranges whose X-Forwarded-For names the client (ADR 0041). */
  readonly trustedProxies: readonly string[];
  readonly feed: FeedConfig;
  /**
   * How long a runner's lease on a stage job lasts from its claim or last renewal. Runners renew
   * every third of it, so it must outlast two missed renewals (ADR 0027).
   */
  readonly leaseDurationMs: LeaseDurationMs;
  readonly capabilities: CapabilitiesConfig;
  /** The largest text document an agent may attach to its run, in bytes (ADR 0031). */
  readonly maxArtifactBytes: number;
  readonly repositories: RepositoriesConfig;
  /** The folder holding the board's production build. Without it the server serves no pages. */
  readonly webRoot?: string;
  /**
   * Where a run's trace can be opened, such as Jaeger's UI, with `{trace_id}` where the trace ID
   * goes (ADR 0038). Without it, the board links to no trace.
   */
  readonly traceUrlTemplate?: string;
}

/** Where the trace ID goes in `CREWBOARD_TRACE_URL_TEMPLATE`. */
export const traceIdPlaceholder = '{trace_id}';

/** A run's trace link from the template: undefined without a template or a trace. */
export function traceUrlOf(template: string | undefined, traceId: string | null): string | null {
  return template === undefined || traceId === null
    ? null
    : template.replace(traceIdPlaceholder, traceId);
}

/**
 * Why a trace URL template cannot be used, or undefined if it can: an http or https URL, once its
 * one `{trace_id}` is filled in. The value is never part of the message.
 */
function traceTemplateProblem(template: string): string | undefined {
  if (template.split(traceIdPlaceholder).length !== 2) {
    return `Expected exactly one ${traceIdPlaceholder} where the trace ID goes.`;
  }
  const filled = template.replace(traceIdPlaceholder, '0'.repeat(32));
  if (!URL.canParse(filled)) {
    return 'Expected a URL.';
  }
  const { protocol } = new URL(filled);
  return protocol === 'http:' || protocol === 'https:'
    ? undefined
    : 'Expected an http or https URL.';
}

/** Where passkeys are used: the relying party and the browser origins allowed to use them. */
export interface WebAuthnConfig {
  /** The domain passkeys are scoped to, such as `crewboard.example.com` or `localhost`. */
  readonly rpId: string;
  /** The name an authenticator shows when it creates a passkey. */
  readonly rpName: string;
  /** Origins whose pages may sign in, and send write requests from a browser. */
  readonly allowedOrigins: readonly string[];
}

/**
 * Where the server keeps repositories, how it builds runners' bundles (ADR 0028), and how large a
 * run's pushed branch may be (ADR 0029).
 */
export interface RepositoriesConfig {
  /**
   * The repositories folder (ADR 0025). The worker creates repositories and their `main`; the
   * server reads them and writes only run branches.
   */
  readonly reposDir: string;
  readonly bundles: BundleLimits;
  /** The largest bundle a runner may push for its run's branch. */
  readonly maxBranchBytes: number;
  /** The largest bundle a person may upload to import a repository (ADR 0051). */
  readonly maxImportBytes: number;
  /** The hosts repositories may be cloned from, by exact name; none means that is off (ADR 0053). */
  readonly importHosts: readonly string[];
  readonly diffs: DiffLimits;
}

/** How the server makes runs' capability tokens (ADR 0011). */
export interface CapabilitiesConfig {
  /** The Ed25519 key tokens are signed with. A key object, so printing the config never shows it. */
  readonly privateKey: KeyObject;
  /** How long a token lasts at most; its lease usually ends it sooner. */
  readonly lifetimeMs: CapabilityLifetimeMs;
}

/** Limits on the live feed (ADR 0023). */
export interface FeedConfig {
  /** How often each stream sends a comment, checks access again and catches up. */
  readonly heartbeatIntervalMs: number;
  /** How much a stream may hold unsent before it waits for the client to read. */
  readonly maxBufferedBytes: number;
  /** How long a stream waits for a client to read before closing it as too slow. */
  readonly drainTimeoutMs: number;
  /** How many of the pool's connections the feed's reads and checks may use at once. */
  readonly maxConcurrentReads: number;
}

/** Not configurable yet; the feed's share of it is checked against it. */
export const databasePoolSize = 10;

/**
 * Node signals that a response has drained only after refusing a write, which it does once the
 * buffer reaches its high-water mark: 16 KiB by default. A smaller cap could wait for a signal
 * that never comes.
 */
const writeHighWaterMarkBytes = 16_384;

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

/** WebAuthn accepts a registrable domain or `localhost` as the relying-party ID. */
const domainPattern =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** Reads an Ed25519 private key from base64 of its PKCS #8 DER form; undefined if it is not one. */
function parseSigningKey(value: string): KeyObject | undefined {
  try {
    const key = createPrivateKey({
      key: Buffer.from(value, 'base64'),
      format: 'der',
      type: 'pkcs8',
    });
    return key.asymmetricKeyType === 'ed25519' ? key : undefined;
  } catch {
    // The caller's message says only what was expected, never anything about the value.
    return undefined;
  }
}

const signingKeyExpected =
  'Expected an Ed25519 private key; make one with `node apps/server/src/capability-key-cli.ts`.';

const environmentSchema = z.object({
  CREWBOARD_HOST: z.string().min(1).default('127.0.0.1'),
  // 0 lets the operating system pick a free port, as tests do; the "Server listening" line names it.
  CREWBOARD_PORT: z.coerce.number().int().min(0).max(65_535).default(8080),
  CREWBOARD_LOG_LEVEL: z.enum(logLevels).default('info'),
  CREWBOARD_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  CREWBOARD_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  CREWBOARD_DATABASE_URL: z.url({
    protocol: /^postgres(ql)?$/,
    error: 'Expected a postgres:// URL.',
  }),
  CREWBOARD_WEBAUTHN_RP_ID: z
    .string({ error: 'Expected the domain passkeys are scoped to, such as localhost.' })
    .regex(domainPattern, 'Expected a lowercase domain name, without scheme, port or path.')
    .refine((rpId) => !/(^|\.)\d+$/.test(rpId), 'Expected a domain name, not an IP address.'),
  CREWBOARD_WEBAUTHN_RP_NAME: z.string().min(1).max(100).default('crewboard'),
  CREWBOARD_ALLOWED_ORIGINS: z
    .string({ error: 'Expected a comma-separated list of origins, such as http://localhost:5173.' })
    .min(1, 'Expected at least one origin.'),
  // Empty, or unset, trusts nobody's X-Forwarded-For.
  CREWBOARD_TRUSTED_PROXIES: z
    .string()
    .default('')
    .transform((list) =>
      list
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry !== ''),
    )
    .refine(
      (entries) => entries.every(isAddressOrCidr),
      'Expected a comma-separated list of IP addresses or CIDR ranges.',
    ),
  CREWBOARD_FEED_HEARTBEAT_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    // Proxies commonly close a connection that has been idle for 60 seconds.
    .max(60_000)
    .default(15_000),
  CREWBOARD_FEED_MAX_BUFFERED_BYTES: z.coerce
    .number()
    .int()
    .min(writeHighWaterMarkBytes)
    .default(262_144),
  CREWBOARD_FEED_DRAIN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  CREWBOARD_FEED_MAX_CONCURRENT_READS: z.coerce
    .number()
    .int()
    .positive()
    .max(
      databasePoolSize - 1,
      `Expected at most ${String(databasePoolSize - 1)}, leaving at least one of the server's ${String(databasePoolSize)} database connections for requests.`,
    )
    .default(4),
  // The domain's parser holds the allowed range, 1 second to 1 hour.
  CREWBOARD_LEASE_DURATION_MS: z.coerce
    .number()
    .default(30_000)
    .transform((value, context) => {
      const duration = parseLeaseDuration(value);
      if (!duration.ok) {
        context.addIssue({ code: 'custom', message: duration.error.message });
        return z.NEVER;
      }
      return duration.value;
    }),
  CREWBOARD_CAPABILITY_PRIVATE_KEY: z
    .string({ error: signingKeyExpected })
    .transform((value, context) => {
      const key = parseSigningKey(value);
      if (key === undefined) {
        context.addIssue({ code: 'custom', message: signingKeyExpected });
        return z.NEVER;
      }
      return key;
    }),
  // The domain's parser holds the allowed range, 1 minute to 1 day.
  CREWBOARD_CAPABILITY_LIFETIME_MS: z.coerce
    .number()
    .default(7_200_000)
    .transform((value, context) => {
      const lifetime = parseCapabilityLifetime(value);
      if (!lifetime.ok) {
        context.addIssue({ code: 'custom', message: lifetime.error.message });
        return z.NEVER;
      }
      return lifetime.value;
    }),
  // The largest document an agent may attach to its run. The database refuses more than 1 MiB.
  CREWBOARD_ARTIFACT_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(1024 * 1024)
    .default(256 * 1024),
  CREWBOARD_REPOS_DIR: z
    .string({ error: 'Expected the absolute path of the repositories folder (ADR 0025).' })
    .refine(isAbsolute, 'Expected an absolute path to the repositories folder.'),
  // Each build runs git on the server; more at once are refused with 503 and Retry-After.
  CREWBOARD_BUNDLE_MAX_CONCURRENT_BUILDS: z.coerce.number().int().min(1).max(64).default(2),
  CREWBOARD_BUNDLE_BUILD_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .max(3_600_000)
    .default(60_000),
  // A run's branch arrives as a bundle that the server stores in its temporary folder while it
  // checks it; a larger one is refused with 413.
  CREWBOARD_RUN_BRANCH_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024 * 1024)
    .max(1024 * 1024 * 1024)
    .default(64 * 1024 * 1024),
  // A repository a person uploads (ADR 0051). The worker checks what it unpacks to by the same
  // setting, so give both the same value. Below the 1 GiB a runner fetches by default.
  CREWBOARD_IMPORT_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1024 * 1024)
    .max(768 * 1024 * 1024)
    .default(512 * 1024 * 1024),
  // The hosts repositories may be cloned from, by exact name (ADR 0053). Empty turns that off. The
  // worker checks them too, so give both the same value.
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
  // A review's diff is untrusted text the server computes with git (ADR 0036): one larger than
  // this is answered with its file statistics only, and git is stopped after the timeout. Each
  // diff takes one of the bundle builds' slots.
  CREWBOARD_DIFF_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(16 * 1024)
    .max(4 * 1024 * 1024)
    .default(512 * 1024),
  CREWBOARD_DIFF_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(10_000),
  CREWBOARD_WEB_ROOT: z
    .string()
    .refine(isAbsolute, 'Expected an absolute path to the board’s build folder, apps/web/dist.')
    .optional(),
  // Such as http://localhost:16686/trace/{trace_id} for the Compose stack's Jaeger.
  CREWBOARD_TRACE_URL_TEMPLATE: z
    .string()
    .max(2_000)
    .superRefine((template, context) => {
      const problem = traceTemplateProblem(template);
      if (problem !== undefined) {
        context.addIssue({ code: 'custom', message: problem });
      }
    })
    .optional(),
});

/** Browsers treat http://localhost as a secure context, so passkeys work there without TLS. */
function isSecureOrigin(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost');
}

/**
 * Checks that every allowed origin can use passkeys scoped to `rpId`: an exact origin, served
 * securely, on the relying-party domain or one of its subdomains. Values never appear in the
 * messages; origins are named by position.
 */
function checkOrigins(
  rpId: string,
  list: string,
): Result<readonly string[], readonly ConfigIssue[]> {
  const origins = list.split(',').map((origin) => origin.trim());
  const issues = origins.flatMap((origin, index): ConfigIssue[] => {
    const position = `origin ${String(index + 1)}`;
    const problem = ((): string | undefined => {
      if (!URL.canParse(origin)) {
        return 'is not a URL';
      }
      const url = new URL(origin);
      if (url.origin !== origin) {
        return 'must be an origin only: scheme, host and port, with no path or trailing slash';
      }
      if (!isSecureOrigin(url)) {
        return 'must use https, or http on localhost';
      }
      if (url.hostname !== rpId && !url.hostname.endsWith(`.${rpId}`)) {
        return 'must be on the CREWBOARD_WEBAUTHN_RP_ID domain or one of its subdomains';
      }
      return undefined;
    })();
    return problem === undefined
      ? []
      : [{ variable: 'CREWBOARD_ALLOWED_ORIGINS', message: `${position} ${problem}.` }];
  });
  return issues.length === 0 ? ok(origins) : err(issues);
}

function invalidConfig(issues: readonly ConfigIssue[]): InvalidConfig {
  return {
    code: 'InvalidConfig',
    message: `Invalid configuration: ${issues.map((issue) => `${issue.variable}: ${issue.message}`).join('; ')}`,
    issues,
  };
}

/** Parses the server's `CREWBOARD_*` variables; other variables are ignored. */
export function parseConfig(
  environment: Readonly<Record<string, string | undefined>>,
): Result<ServerConfig, InvalidConfig> {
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
  const origins = checkOrigins(values.CREWBOARD_WEBAUTHN_RP_ID, values.CREWBOARD_ALLOWED_ORIGINS);
  if (!origins.ok) {
    return err(invalidConfig(origins.error));
  }
  return ok({
    host: values.CREWBOARD_HOST,
    port: values.CREWBOARD_PORT,
    logLevel: values.CREWBOARD_LOG_LEVEL,
    shutdownTimeoutMs: values.CREWBOARD_SHUTDOWN_TIMEOUT_MS,
    requestTimeoutMs: values.CREWBOARD_REQUEST_TIMEOUT_MS,
    databaseStartupTimeoutMs: values.CREWBOARD_DATABASE_STARTUP_TIMEOUT_MS,
    databaseUrl: values.CREWBOARD_DATABASE_URL,
    databasePoolSize,
    webAuthn: {
      rpId: values.CREWBOARD_WEBAUTHN_RP_ID,
      rpName: values.CREWBOARD_WEBAUTHN_RP_NAME,
      allowedOrigins: origins.value,
    },
    trustedProxies: values.CREWBOARD_TRUSTED_PROXIES,
    feed: {
      heartbeatIntervalMs: values.CREWBOARD_FEED_HEARTBEAT_INTERVAL_MS,
      maxBufferedBytes: values.CREWBOARD_FEED_MAX_BUFFERED_BYTES,
      drainTimeoutMs: values.CREWBOARD_FEED_DRAIN_TIMEOUT_MS,
      maxConcurrentReads: values.CREWBOARD_FEED_MAX_CONCURRENT_READS,
    },
    leaseDurationMs: values.CREWBOARD_LEASE_DURATION_MS,
    capabilities: {
      privateKey: values.CREWBOARD_CAPABILITY_PRIVATE_KEY,
      lifetimeMs: values.CREWBOARD_CAPABILITY_LIFETIME_MS,
    },
    maxArtifactBytes: values.CREWBOARD_ARTIFACT_MAX_BYTES,
    repositories: {
      reposDir: values.CREWBOARD_REPOS_DIR,
      bundles: {
        maxConcurrentBuilds: values.CREWBOARD_BUNDLE_MAX_CONCURRENT_BUILDS,
        buildTimeoutMs: values.CREWBOARD_BUNDLE_BUILD_TIMEOUT_MS,
      },
      maxBranchBytes: values.CREWBOARD_RUN_BRANCH_MAX_BYTES,
      maxImportBytes: values.CREWBOARD_IMPORT_MAX_BYTES,
      importHosts: values.CREWBOARD_IMPORT_ALLOWED_HOSTS,
      diffs: {
        maxBytes: values.CREWBOARD_DIFF_MAX_BYTES,
        timeoutMs: values.CREWBOARD_DIFF_TIMEOUT_MS,
      },
    },
    ...(values.CREWBOARD_WEB_ROOT === undefined ? {} : { webRoot: values.CREWBOARD_WEB_ROOT }),
    ...(values.CREWBOARD_TRACE_URL_TEMPLATE === undefined
      ? {}
      : { traceUrlTemplate: values.CREWBOARD_TRACE_URL_TEMPLATE }),
  });
}
