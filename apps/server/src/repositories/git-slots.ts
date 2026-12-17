// How many git commands the server runs at once for runners: building a bundle (ADR 0028) and
// importing a run's branch (ADR 0029) share one cap, so neither can crowd out the API.

export interface GitSlots {
  /** A release function if a slot is free; undefined if every slot is taken. */
  tryAcquire(): (() => void) | undefined;
}

export function createGitSlots(max: number): GitSlots {
  let taken = 0;
  return {
    tryAcquire: () => {
      if (taken >= max) {
        return undefined;
      }
      taken += 1;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          taken -= 1;
        }
      };
    },
  };
}
