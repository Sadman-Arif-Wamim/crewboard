import { isAbsolute } from 'node:path';
import { err, ok, type DomainError, type Result } from '@crewboard/kernel';
import { z } from 'zod';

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
  readonly webAuthn: WebAuthnConfig;
  /** The folder holding the board's production build. Without it the server serves no pages. */
  readonly webRoot?: string;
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
  CREWBOARD_WEB_ROOT: z
    .string()
    .refine(isAbsolute, 'Expected an absolute path to the board’s build folder, apps/web/dist.')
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
    webAuthn: {
      rpId: values.CREWBOARD_WEBAUTHN_RP_ID,
      rpName: values.CREWBOARD_WEBAUTHN_RP_NAME,
      allowedOrigins: origins.value,
    },
    ...(values.CREWBOARD_WEB_ROOT === undefined ? {} : { webRoot: values.CREWBOARD_WEB_ROOT }),
  });
}
