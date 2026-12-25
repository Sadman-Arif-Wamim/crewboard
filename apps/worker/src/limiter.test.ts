import { describe, expect, it } from 'vitest';
import { createLimiter } from './limiter.ts';

const never = new AbortController().signal;

describe('createLimiter', () => {
  it('runs up to its limit at once, and the others in order as places free up', async () => {
    const limiter = createLimiter(2);
    const started: string[] = [];
    const work = (name: string) => {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      const done = limiter.run(() => {
        started.push(name);
        return promise;
      }, never);
      return { finish: () => (resolve(undefined), done) };
    };
    const [a, , c] = [work('a'), work('b'), work('c'), work('d')];
    await Promise.resolve();
    expect(started).toEqual(['a', 'b']);
    await a.finish();
    expect(started).toEqual(['a', 'b', 'c']);
    await c.finish();
    expect(started).toEqual(['a', 'b', 'c', 'd']);
  });

  it('gives a place back when the work fails', async () => {
    const limiter = createLimiter(1);
    const failing = limiter.run(() => Promise.reject(new Error('Example fault.')), never);
    await expect(failing).rejects.toThrow('Example fault.');
    await expect(limiter.run(() => Promise.resolve('next'), never)).resolves.toBe('next');
  });

  it('lets work that gives up waiting go, without taking a place', async () => {
    const limiter = createLimiter(1);
    const { promise, resolve } = Promise.withResolvers<undefined>();
    const first = limiter.run(() => promise, never);
    const gone = new AbortController();
    const second = limiter.run(() => Promise.resolve('second'), gone.signal);
    const third = limiter.run(() => Promise.resolve('third'), never);
    gone.abort(new Error('Example cancellation.'));
    await expect(second).rejects.toThrow('Example cancellation.');
    resolve(undefined);
    await first;
    await expect(third).resolves.toBe('third');
  });
});
