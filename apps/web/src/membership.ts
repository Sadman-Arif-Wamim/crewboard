// What the page knows of the person's organizations and roles is read once and kept for a while.
// Someone else can change it meanwhile, and the server's next answer then says so.
import type { Fetch } from '@crewboard/sdk';
import type { QueryClient } from '@tanstack/react-query';
import { meQueryKey } from './api.ts';

/** Refusals that say the page no longer knows the person's membership or role (ADR 0059). */
const staleCodes: readonly unknown[] = ['NotAMember', 'AdminRequired'];

/** How long after one such refusal the next ones, of the same page, are not acted on again. */
export const quietMs = 5_000;

async function codeOf(response: Response): Promise<unknown> {
  try {
    const body: unknown = await response.json();
    return typeof body === 'object' && body !== null && 'code' in body ? body.code : undefined;
  } catch {
    return undefined;
  }
}

/** Sends requests through `send`, and calls `onStale` when an answer shows the membership changed. */
export function watchMembership(
  send: Fetch,
  onStale: () => void,
  nowEpochMs: () => number = Date.now,
): Fetch {
  let actedAt = -Infinity;
  return async (request) => {
    const response = await send(request);
    if (response.status === 403 && staleCodes.includes(await codeOf(response.clone()))) {
      const now = nowEpochMs();
      if (now - actedAt >= quietMs) {
        actedAt = now;
        onStale();
      }
    }
    return response;
  };
}

/**
 * Reads again who the person is and where they belong, then lets the routes decide what they may
 * see: someone in no organization any more lands on the page that says so.
 */
export async function rereadMembership(
  queryClient: QueryClient,
  router: { readonly invalidate: () => Promise<void> },
): Promise<void> {
  await queryClient.invalidateQueries({ queryKey: meQueryKey, refetchType: 'none' });
  await router.invalidate();
}
