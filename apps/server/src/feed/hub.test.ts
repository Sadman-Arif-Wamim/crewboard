import { OrgId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import { describe, expect, it } from 'vitest';
import { createFeedHub, type FeedSubscriber } from './hub.ts';

const ids = createSeededIdGenerator(createManualClock({ startEpochMs: 0 }), createSeededRandom(4));

function aSubscriber() {
  const calls: string[] = [];
  const subscriber: FeedSubscriber = {
    wake: () => calls.push('wake'),
    close: () => calls.push('close'),
  };
  return { subscriber, calls };
}

describe('createFeedHub', () => {
  it("wakes only the named organization's subscribers", () => {
    const hub = createFeedHub();
    const [orgA, orgB] = [OrgId.generate(ids), OrgId.generate(ids)];
    const a = aSubscriber();
    const b = aSubscriber();
    hub.subscribe(orgA, a.subscriber);
    hub.subscribe(orgB, b.subscriber);
    hub.wake(orgA);
    expect(a.calls).toEqual(['wake']);
    expect(b.calls).toEqual([]);
  });

  it('wakes everyone after a reconnect, and nobody once unsubscribed', () => {
    const hub = createFeedHub();
    const [orgA, orgB] = [OrgId.generate(ids), OrgId.generate(ids)];
    const a = aSubscriber();
    const b = aSubscriber();
    const unsubscribeA = hub.subscribe(orgA, a.subscriber);
    hub.subscribe(orgB, b.subscriber);
    hub.wakeAll();
    unsubscribeA();
    hub.wakeAll();
    hub.wake(orgA);
    expect(a.calls).toEqual(['wake']);
    expect(b.calls).toEqual(['wake', 'wake']);
  });

  it('lets a subscriber leave while it is being woken', () => {
    const hub = createFeedHub();
    const orgId = OrgId.generate(ids);
    const later = aSubscriber();
    const unsubscribe = hub.subscribe(orgId, {
      wake: () => {
        unsubscribe();
      },
      close: () => undefined,
    });
    hub.subscribe(orgId, later.subscriber);
    hub.wake(orgId);
    expect(later.calls).toEqual(['wake']);
  });

  it('closes every subscriber, and any that subscribe afterwards', () => {
    const hub = createFeedHub();
    const orgId = OrgId.generate(ids);
    const before = aSubscriber();
    const after = aSubscriber();
    hub.subscribe(orgId, before.subscriber);
    hub.closeAll();
    hub.subscribe(orgId, after.subscriber);
    hub.wake(orgId);
    expect(before.calls).toEqual(['close']);
    expect(after.calls).toEqual(['close']);
  });
});
