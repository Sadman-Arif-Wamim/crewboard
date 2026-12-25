import { describe, expect, it } from 'vitest';
import { createGitSlots, SlotGivenAway } from './git-slots.ts';

const never = new AbortController().signal;

describe('createGitSlots', () => {
  it('hands out at most its number of slots, and takes each back once', () => {
    const slots = createGitSlots(2);
    const first = slots.tryAcquire();
    const second = slots.tryAcquire();
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(slots.tryAcquire()).toBeUndefined();

    first?.();
    first?.();
    expect(slots.tryAcquire()).toBeDefined();
    expect(slots.tryAcquire()).toBeUndefined();
  });

  it('leaves a slot free of downloads when there is more than one', async () => {
    const slots = createGitSlots(2);
    const download = await slots.acquireForDownload(0, never);
    expect(await slots.acquireForDownload(1, never)).toBeUndefined();
    expect(await slots.acquireForRunner()).toBeDefined();
    expect(download?.givenAway.aborted).toBe(false);
  });

  it('gives a runner the only slot, once the download that holds it has stopped', async () => {
    const slots = createGitSlots(1);
    const download = await slots.acquireForDownload(0, never);
    let isRunning = false;
    const runner = slots.acquireForRunner().then((release) => {
      isRunning = true;
      return release;
    });

    expect(download?.givenAway.reason).toBeInstanceOf(SlotGivenAway);
    await Promise.resolve();
    expect(isRunning).toBe(false);
    // One download has one slot to give, so the next runner is told to come back.
    expect(await slots.acquireForRunner()).toBeUndefined();

    download?.release();
    download?.release();
    const release = await runner;
    expect(slots.tryAcquire()).toBeUndefined();

    const next = slots.acquireForDownload(5_000, never);
    release?.();
    expect((await next)?.givenAway.aborted).toBe(false);
  });

  it('lets a waiting download go when its client does, keeping no place for it', async () => {
    const slots = createGitSlots(1);
    const release = slots.tryAcquire();
    const client = new AbortController();
    const gone = slots.acquireForDownload(5_000, client.signal);
    client.abort(new Error('Example: the client left.'));
    await expect(gone).rejects.toThrow('the client left');
    release?.();
    expect(slots.tryAcquire()).toBeDefined();
  });
});
