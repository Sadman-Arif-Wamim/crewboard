// Bounds what a job may put on the sandbox's disk (ADR 0054). Docker cannot limit a volume, so while a
// program runs the launcher measures what the job's folders hold, and stops the program past the
// limit. Other programs write to the same disk, so its free space says nothing about the job: it is
// only a floor, looked at more often, that keeps a fast writer from filling the machine.

/** What a job's folders may hold unless the operator says otherwise. */
export const defaultMaxDiskBytes = 10 * 1024 ** 3;
/** The space that must stay free on the disk, whoever used the rest. */
export const minFreeDiskBytes = 2 * 1024 ** 3;

const freeCheckMs = 1_000;
const shortestWaitMs = 2_000;
const longestWaitMs = 30_000;
/** Waiting a multiple of the last measurement keeps measuring a small part of the disk's work. */
const waitPerMeasuredMs = 4;
/** One can fail because the program is busy or in the way; a program that stops them all is not. */
const maxFailedMeasurements = 3;

export interface DiskWatchDeps {
  /** The bytes the job's folders hold now; undefined when it could not be measured. */
  measure(): Promise<number | undefined>;
  /** The bytes free on the disk below them. */
  free(): Promise<number>;
  readonly nowMs: () => number;
  /** Resolves after `ms`, or as soon as `signal` aborts. */
  wait(ms: number, signal: AbortSignal): Promise<void>;
}

const gib = (bytes: number) => `${String(Math.round((bytes / 1024 ** 3) * 10) / 10)} GiB`;

/**
 * Watches the disk until the returned function is called, and calls `stop` at most once, with why.
 * Never throws: a disk that cannot be read counts as one that is full.
 */
export function watchDisk(
  deps: DiskWatchDeps,
  maxBytes: number,
  stop: (why: string) => void,
): () => void {
  const over = new AbortController();
  const { signal } = over;
  const end = (why: string) => {
    if (!signal.aborted) {
      over.abort();
      stop(why);
    }
  };

  const watchFree = async () => {
    while (!signal.aborted) {
      if ((await deps.free()) < minFreeDiskBytes) {
        end(`Stopped: less than ${gib(minFreeDiskBytes)} is free on the sandbox's disk.`);
        return;
      }
      await deps.wait(freeCheckMs, signal);
    }
  };

  const watchHeld = async () => {
    let failed = 0;
    let waitMs = shortestWaitMs;
    for (;;) {
      await deps.wait(waitMs, signal);
      if (signal.aborted) {
        return;
      }
      const startedMs = deps.nowMs();
      const held = await deps.measure();
      const tookMs = deps.nowMs() - startedMs;
      waitMs = Math.min(longestWaitMs, Math.max(shortestWaitMs, tookMs * waitPerMeasuredMs));
      failed = held === undefined ? failed + 1 : 0;
      if (held !== undefined && held > maxBytes) {
        end(`Stopped: the job's files take ${gib(held)}, and at most ${gib(maxBytes)} is allowed.`);
      } else if (failed === maxFailedMeasurements) {
        end("Stopped: the disk that the job's files take could not be measured.");
      }
    }
  };

  for (const watch of [watchFree, watchHeld]) {
    watch().catch(() => {
      end("Stopped: the sandbox's disk could not be read.");
    });
  }
  return () => {
    over.abort();
  };
}

/** The operator's limit in bytes, or undefined when `value` is not one. */
export function parseMaxDiskBytes(value: string | undefined): number | undefined {
  if (value === undefined || value === '') {
    return defaultMaxDiskBytes;
  }
  const bytes = /^\d+$/.test(value) ? Number(value) : 0;
  return bytes > 0 && Number.isSafeInteger(bytes) ? bytes : undefined;
}

/** The sum in the output of `du --summarize --total --block-size=1`, whose last line holds it. */
export function totalOfDu(output: string): number | undefined {
  const total = /^(\d+)\ttotal$/m.exec(output)?.[1];
  return total === undefined ? undefined : Number(total);
}
