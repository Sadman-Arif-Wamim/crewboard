import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.ts';

describe('createLogger', () => {
  it('writes JSON lines with the pid but never the host name', async () => {
    const stream = new PassThrough();
    const lines: string[] = [];
    stream.on('data', (chunk: Buffer) => lines.push(...chunk.toString().trim().split('\n')));
    const logger = createLogger({ level: 'info', stream, pid: 4242 });
    logger.info({ runner_name: 'runner-1' }, 'runner started');
    logger.debug('not at this level');
    await new Promise((resolve) => setImmediate(resolve));
    expect(lines).toHaveLength(1);
    const line: unknown = JSON.parse(lines[0] ?? '');
    expect(line).toMatchObject({
      level: 30,
      pid: 4242,
      runner_name: 'runner-1',
      msg: 'runner started',
    });
    expect(line).not.toHaveProperty('hostname');
  });
});
