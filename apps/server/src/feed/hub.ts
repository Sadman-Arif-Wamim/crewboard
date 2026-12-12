import type { OrgId } from '@crewboard/kernel';

/** One open live feed, as the hub sees it. */
export interface FeedSubscriber {
  /**
   * The organization may have new events. A hint only: the subscriber reads what is there and
   * checks its client may see it before sending anything (ADR 0021).
   */
  wake(): void;
  /** Ends the stream, as on shutdown. */
  close(): void;
}

/**
 * The server's open live feeds, by organization. It fans the one listening connection's
 * notifications out to them, so the server listens once, however many clients it serves.
 */
export interface FeedHub {
  /**
   * Adds a subscriber and returns the function that removes it. Once the hub is closed, a new
   * subscriber is closed at once, so a stream that opens during shutdown cannot hold it up.
   */
  subscribe(orgId: OrgId, subscriber: FeedSubscriber): () => void;
  /** Wakes the organization's subscribers: a notification named it. */
  wake(orgId: OrgId): void;
  /** Wakes every subscriber: the listener reconnected, so notifications may have been missed. */
  wakeAll(): void;
  /** Closes every subscriber, and every later one; wakes do nothing from then on. */
  closeAll(): void;
}

export function createFeedHub(): FeedHub {
  const subscribers = new Map<OrgId, Set<FeedSubscriber>>();
  // An object, not a `let`: closeAll() changes it between calls, which narrowing cannot see.
  const hub = { closed: false };

  const everyone = (): FeedSubscriber[] => [...subscribers.values()].flatMap((set) => [...set]);

  return {
    subscribe: (orgId, subscriber) => {
      if (hub.closed) {
        subscriber.close();
        return () => undefined;
      }
      const ofOrg = subscribers.get(orgId) ?? new Set<FeedSubscriber>();
      ofOrg.add(subscriber);
      subscribers.set(orgId, ofOrg);
      return () => {
        ofOrg.delete(subscriber);
        if (ofOrg.size === 0 && subscribers.get(orgId) === ofOrg) {
          subscribers.delete(orgId);
        }
      };
    },
    wake: (orgId) => {
      if (hub.closed) {
        return;
      }
      // A copy: a subscriber may remove itself while it is being woken.
      for (const subscriber of [...(subscribers.get(orgId) ?? [])]) {
        subscriber.wake();
      }
    },
    wakeAll: () => {
      if (hub.closed) {
        return;
      }
      for (const subscriber of everyone()) {
        subscriber.wake();
      }
    },
    closeAll: () => {
      hub.closed = true;
      const open = everyone();
      subscribers.clear();
      for (const subscriber of open) {
        subscriber.close();
      }
    },
  };
}
