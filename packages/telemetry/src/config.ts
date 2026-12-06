import { err, ok, type DomainError, type Result } from '@crewboard/kernel';
import { z } from 'zod';

/** The telemetry settings every process shares, parsed once from the environment at startup. */
export interface TelemetryConfig {
  /** The OTLP/HTTP receiver's base URL; traces go to `<otlpEndpoint>/v1/traces`. */
  readonly otlpEndpoint: string;
  /** Where the process runs, such as `development` or `production`. */
  readonly environment: string;
  /** The share of new traces to record, from 0 to 1. Traces that arrive sampled stay sampled. */
  readonly traceSampleRatio: number;
}

/** One environment variable that is missing or invalid. The value itself is never included. */
export interface TelemetryConfigIssue {
  readonly variable: string;
  readonly message: string;
}

export interface InvalidTelemetryConfig extends DomainError<'InvalidConfig'> {
  readonly issues: readonly TelemetryConfigIssue[];
}

const environmentSchema = z.object({
  CREWBOARD_OTLP_ENDPOINT: z
    .url({ protocol: /^https?$/, error: 'Expected an http:// or https:// URL.' })
    .default('http://127.0.0.1:4318'),
  CREWBOARD_ENVIRONMENT: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'Expected lowercase letters, digits and hyphens.')
    .default('development'),
  // Not z.coerce: it would read an empty value as 0 and silently stop recording traces.
  CREWBOARD_TRACE_SAMPLE_RATIO: z
    .string()
    .regex(/^(0(\.\d+)?|1(\.0+)?)$/, 'Expected a number from 0 to 1, such as 0.25.')
    .transform(Number)
    .default(1),
});

/** Parses the shared `CREWBOARD_*` telemetry variables; other variables are ignored. */
export function parseTelemetryConfig(
  environment: Readonly<Record<string, string | undefined>>,
): Result<TelemetryConfig, InvalidTelemetryConfig> {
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
    otlpEndpoint: values.CREWBOARD_OTLP_ENDPOINT.replace(/\/+$/, ''),
    environment: values.CREWBOARD_ENVIRONMENT,
    traceSampleRatio: values.CREWBOARD_TRACE_SAMPLE_RATIO,
  });
}
