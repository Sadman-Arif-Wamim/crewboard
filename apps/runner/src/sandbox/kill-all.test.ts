import { describe, expect, it } from 'vitest';
import { killAll } from './kill-all.ts';

const failing = (code: string) => () => {
  throw Object.assign(new Error(`kill ${code}`), { code });
};

describe('killing everything in the sandbox', () => {
  it('is one call for every process, which none can ignore', () => {
    const calls: unknown[] = [];
    killAll((...call) => calls.push(call));
    expect(calls).toEqual([[-1, 'SIGKILL']]);
  });

  it.each(['ESRCH', 'EACCES'])('goes on when Linux answers %s', (code) => {
    expect(() => {
      killAll(failing(code));
    }).not.toThrow();
  });

  it('throws on anything else, such as a launcher without the right to kill', () => {
    expect(() => {
      killAll(failing('EPERM'));
    }).toThrow('kill EPERM');
  });
});
