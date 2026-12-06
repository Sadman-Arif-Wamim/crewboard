import { assertNever } from '@crewboard/kernel';
import { traceLogFields } from '@crewboard/telemetry';
import type {
  FlushableLogger,
  LogLevel as TemporalLogLevel,
  LogMetadata,
} from '@temporalio/worker';
import { pino, type Logger } from 'pino';
import type { LogLevel } from './config.ts';

export type { Logger } from 'pino';

export interface LoggerOptions {
  readonly level: LogLevel;
  /** Where JSON log lines go. Defaults to standard output; tests pass their own stream. */
  readonly stream?: NodeJS.WritableStream;
  /**
   * Replaces pino's `pid` and `hostname` base fields. Tests pass fixed values, so captured lines
   * never carry the real host name. Defaults to the real ones.
   */
  readonly base?: { readonly pid: number; readonly hostname: string };
}

/**
 * Creates the worker's logger. It uses pino's defaults, as Fastify does for the server, so
 * server and worker lines share one format: numeric `level`, `time` in epoch milliseconds,
 * `pid`, `hostname` and `msg`, with errors under `err`. Lines logged inside a span also carry its
 * `trace_id` and `span_id`.
 */
export function createLogger(options: LoggerOptions): Logger {
  const pinoOptions = {
    level: options.level,
    mixin: traceLogFields,
    ...(options.base === undefined ? {} : { base: { ...options.base } }),
  };
  return options.stream === undefined ? pino(pinoOptions) : pino(pinoOptions, options.stream);
}

const pinoMethods = {
  TRACE: 'trace',
  DEBUG: 'debug',
  INFO: 'info',
  WARN: 'warn',
  ERROR: 'error',
} as const satisfies Record<TemporalLogLevel, string>;

function snakeCase(key: string): string {
  return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

/**
 * Temporal's metadata uses camelCase keys and puts errors under `error`. The server's lines use
 * snake_case keys and `err`, which pino serializes with its stack, so both are renamed. Symbol
 * keys, such as Temporal's internal timestamp, are dropped, and so is an activity's task token:
 * whoever holds it can complete the activity, so it is a secret.
 */
export function toLogFields(meta: LogMetadata | undefined): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta ?? {})) {
    if (key === 'taskToken') {
      continue;
    }
    fields[key === 'error' ? 'err' : snakeCase(key)] = value;
  }
  return fields;
}

/**
 * Adapts a pino logger to the logger Temporal's Runtime expects, so the SDK's own messages and
 * those from workflow and activity code come out in the same format as everything else.
 */
export function toTemporalLogger(logger: Logger): FlushableLogger {
  const log = (level: TemporalLogLevel, message: string, meta?: LogMetadata): void => {
    logger[pinoMethods[level]](toLogFields(meta), message);
  };
  return {
    log,
    trace: (message, meta) => {
      log('TRACE', message, meta);
    },
    debug: (message, meta) => {
      log('DEBUG', message, meta);
    },
    info: (message, meta) => {
      log('INFO', message, meta);
    },
    warn: (message, meta) => {
      log('WARN', message, meta);
    },
    error: (message, meta) => {
      log('ERROR', message, meta);
    },
    flush: () => {
      logger.flush();
    },
  };
}

/**
 * The most verbose level Temporal's native core should forward. Forwarding nothing the logger
 * would drop anyway keeps the core from producing messages only to discard them.
 */
export function coreLogLevel(level: LogLevel): TemporalLogLevel {
  switch (level) {
    case 'trace':
      return 'TRACE';
    case 'debug':
      return 'DEBUG';
    case 'info':
      return 'INFO';
    case 'warn':
      return 'WARN';
    case 'error':
    case 'fatal':
    case 'silent':
      return 'ERROR';
    default:
      return assertNever(level);
  }
}
