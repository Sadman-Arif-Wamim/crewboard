import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  coreLogLevel,
  createLogger,
  toLogFields,
  toTemporalLogger,
  type LoggerOptions,
} from './logger.ts';

/** Fixed base fields, so captured lines never carry the real host name or process ID. */
const base = { pid: 0, hostname: 'test-host.example' } as const;

function testLogger(level: LoggerOptions['level'], stream: Writable) {
  return createLogger({ level, stream, base });
}

function capture(): { readonly stream: Writable; readonly lines: () => Record<string, unknown>[] } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
  });
  return {
    stream,
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

describe('createLogger', () => {
  it('writes the same base fields as the server', () => {
    const output = capture();
    testLogger('info', output.stream).info('worker started');
    const [line] = output.lines();
    expect(Object.keys(line ?? {}).sort()).toEqual(['hostname', 'level', 'msg', 'pid', 'time']);
    expect(line).toMatchObject({ level: 30, msg: 'worker started', ...base });
  });

  it('drops messages below its level', () => {
    const output = capture();
    testLogger('warn', output.stream).info('not written');
    expect(output.lines()).toEqual([]);
  });
});

describe('toTemporalLogger', () => {
  it('writes Temporal messages at the matching level with snake_case fields', () => {
    const output = capture();
    const logger = toTemporalLogger(testLogger('trace', output.stream));
    logger.trace('a', { sdkComponent: 'worker' });
    logger.debug('b');
    logger.info('c', { taskQueue: 'example-queue' });
    logger.warn('d');
    logger.error('e');
    logger.log('WARN', 'f', { workflowId: 'example-workflow' });
    expect(
      output.lines().map(({ level, msg, sdk_component, task_queue, workflow_id }) => ({
        level,
        msg,
        sdk_component,
        task_queue,
        workflow_id,
      })),
    ).toEqual([
      { level: 10, msg: 'a', sdk_component: 'worker' },
      { level: 20, msg: 'b' },
      { level: 30, msg: 'c', task_queue: 'example-queue' },
      { level: 40, msg: 'd' },
      { level: 50, msg: 'e' },
      { level: 40, msg: 'f', workflow_id: 'example-workflow' },
    ]);
  });

  it('serializes errors under err, with their stack', () => {
    const output = capture();
    const logger = toTemporalLogger(testLogger('info', output.stream));
    logger.error('activity failed', { error: new Error('example failure') });
    expect(output.lines()[0]?.['err']).toMatchObject({
      type: 'Error',
      message: 'example failure',
      stack: expect.stringContaining('example failure') as unknown,
    });
  });
});

describe('toLogFields', () => {
  it('drops symbol keys', () => {
    expect(toLogFields({ [Symbol.for('log_timestamp')]: 1n, runId: 'example-run' })).toEqual({
      run_id: 'example-run',
    });
  });

  it('never logs an activity task token', () => {
    expect(toLogFields({ taskToken: 'example-task-token', activityId: '1' })).toEqual({
      activity_id: '1',
    });
  });

  it('accepts missing metadata', () => {
    expect(toLogFields(undefined)).toEqual({});
  });
});

describe('coreLogLevel', () => {
  it('forwards no more from the core than the logger keeps', () => {
    expect(
      (['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'] as const).map(coreLogLevel),
    ).toEqual(['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'ERROR', 'ERROR']);
  });
});
