// Ends everything in the sandbox at once (ADR 0045). Kept apart from launcher-main.ts, which starts
// the launcher as soon as it is loaded.

/** ESRCH: there was nothing to kill. EACCES: Linux was not let near one of them, and killed the rest. */
const expected: readonly unknown[] = ['ESRCH', 'EACCES'];

/**
 * Kills every process but this one and the container's first, in one call that no fork can outrun.
 * It does not say whether all are gone: whoever relies on that must look.
 *
 * Docker starts the container's health check from outside, every few seconds. Until that process has
 * taken on the container's AppArmor profile, AppArmor refuses to let it be killed. Linux still kills
 * all the others, and then reports the refusal as if the whole call had failed.
 */
export function killAll(
  kill: (pid: number, signal: NodeJS.Signals) => unknown = (pid, signal) =>
    process.kill(pid, signal),
): void {
  try {
    kill(-1, 'SIGKILL');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && expected.includes(error.code))) {
      throw error;
    }
  }
}
