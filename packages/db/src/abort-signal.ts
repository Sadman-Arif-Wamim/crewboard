import type { CancellationSignal } from '@crewboard/kernel';

/**
 * Runs `work` with a runtime `AbortSignal` that aborts with `signal`'s reason: at once if
 * `signal` has already aborted, otherwise when it does. The listener on `signal` is removed when
 * `work` settles, so a signal that outlives many operations never collects listeners.
 */
export async function withAbortSignal<T>(
  signal: CancellationSignal,
  work: (abortSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const forward = (): void => {
    controller.abort(signal.reason);
  };
  if (signal.aborted) {
    controller.abort(signal.reason);
  } else {
    signal.addEventListener('abort', forward, { once: true });
  }
  try {
    return await work(controller.signal);
  } finally {
    signal.removeEventListener('abort', forward);
  }
}
