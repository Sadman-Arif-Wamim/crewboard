import { traceLogFields } from '@crewboard/telemetry';
import { pino, type Logger } from 'pino';
import type { LogLevel } from './config.ts';

export type { Logger } from 'pino';

export interface LoggerOptions {
  readonly level: LogLevel;
  /** Where JSON log lines go. Defaults to standard output; tests pass their own stream. */
  readonly stream?: NodeJS.WritableStream;
  /** Replaces pino's `pid` base field. Tests pass a fixed one. Defaults to the real one. */
  readonly pid?: number;
}

/**
 * Creates the runner's logger, in the server's and worker's format: numeric `level`, `time` in
 * epoch milliseconds, `pid` and `msg`, with errors under `err`, and `trace_id` and `span_id`
 * inside a span. Unlike theirs, its lines never carry the host name: a runner runs on someone's
 * own machine, and its logs may be shared to get help.
 */
export function createLogger(options: LoggerOptions): Logger {
  const pinoOptions = {
    level: options.level,
    mixin: traceLogFields,
    base: { pid: options.pid ?? process.pid },
  };
  return options.stream === undefined ? pino(pinoOptions) : pino(pinoOptions, options.stream);
}
