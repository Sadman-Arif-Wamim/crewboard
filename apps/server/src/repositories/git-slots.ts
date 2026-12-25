// How many git commands the server runs at once: building a runner's bundle (ADR 0028), importing a
// run's branch (ADR 0029), computing a review's diff (ADR 0036) and building a person's download
// (ADR 0052) share one cap, so none can crowd out the API. Runners go first. Downloads leave one
// slot free for them where there is more than one, and a runner that still finds none takes the
// slot of a download, whose git is stopped and starts over later.

/** Why a download's git was stopped: a runner needed its slot. */
export class SlotGivenAway extends Error {
  override readonly name = 'SlotGivenAway';

  constructor() {
    super('A runner needed this git slot.');
  }
}

export interface DownloadSlot {
  /** Aborts when a runner needs the slot. Stop git, then release: the runner waits for that. */
  readonly givenAway: AbortSignal;
  release(): void;
}

export interface GitSlots {
  /** A release function if a slot is free; undefined if every slot is taken. */
  tryAcquire(): (() => void) | undefined;
  /**
   * The same for a runner's work, but takes a download's slot when none is free: it then resolves
   * once that download has stopped. Undefined only when no download holds a slot either.
   */
  acquireForRunner(): Promise<(() => void) | undefined>;
  /** A slot for a download, waiting up to `waitMs` for one; undefined if none came free. */
  acquireForDownload(waitMs: number, signal: AbortSignal): Promise<DownloadSlot | undefined>;
}

interface Download {
  readonly stop: AbortController;
  /** The runner that gets the slot once this download has let go of it. */
  heir?: (release: () => void) => void;
}

function once(work: () => void): () => void {
  let isDone = false;
  return () => {
    if (!isDone) {
      isDone = true;
      work();
    }
  };
}

export function createGitSlots(max: number): GitSlots {
  // With a single slot a download may take it: a runner gets it back at once.
  const maxDownloads = Math.max(1, max - 1);
  let taken = 0;
  const downloads = new Set<Download>();
  const waiting: (() => void)[] = [];

  const canDownload = () => taken < max && downloads.size < maxDownloads;
  const free = () => {
    taken -= 1;
    if (canDownload()) {
      waiting.shift()?.();
    }
  };
  const tryAcquire = () => {
    if (taken >= max) {
      return undefined;
    }
    taken += 1;
    return once(free);
  };
  const startDownload = (): DownloadSlot => {
    const download: Download = { stop: new AbortController() };
    taken += 1;
    downloads.add(download);
    return {
      givenAway: download.stop.signal,
      release: once(() => {
        downloads.delete(download);
        if (download.heir === undefined) {
          free();
        } else {
          download.heir(once(free));
        }
      }),
    };
  };

  return {
    tryAcquire,
    acquireForRunner: () => {
      const release = tryAcquire();
      const yielding = [...downloads].find((download) => download.heir === undefined);
      if (release !== undefined || yielding === undefined) {
        return Promise.resolve(release);
      }
      return new Promise((resolve) => {
        yielding.heir = resolve;
        yielding.stop.abort(new SlotGivenAway());
      });
    },
    acquireForDownload: (waitMs, signal) =>
      new Promise((resolve, reject) => {
        signal.throwIfAborted();
        if (canDownload()) {
          resolve(startDownload());
          return;
        }
        const leave = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', giveUp);
          const at = waiting.indexOf(start);
          if (at !== -1) {
            waiting.splice(at, 1);
          }
        };
        const start = () => {
          leave();
          resolve(startDownload());
        };
        const giveUp = () => {
          leave();
          reject(signal.reason as Error);
        };
        const timer = setTimeout(() => {
          leave();
          resolve(undefined);
        }, waitMs);
        waiting.push(start);
        signal.addEventListener('abort', giveUp, { once: true });
      }),
  };
}
