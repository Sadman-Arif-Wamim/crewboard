import { queryOptions } from '@tanstack/react-query';
import type { Api, Refusal, Runner } from './api.ts';

/** How often waiting requests are read again: a runner polls every 5 seconds, and so does the page. */
export const pendingPairingsRefetchMs = 5_000;
/** How often runners are read again, so "offline" and new work show within a quarter of a minute. */
export const runnersRefetchMs = 15_000;

export function pendingPairingsQueryKey(organizationId: string) {
  return ['runner-pairings', organizationId] as const;
}

export function runnersQueryKey(organizationId: string) {
  return ['runners', organizationId] as const;
}

export function pendingPairingsQuery(api: Api, organizationId: string) {
  return queryOptions({
    queryKey: pendingPairingsQueryKey(organizationId),
    queryFn: () => api.pendingPairings(organizationId),
    refetchInterval: pendingPairingsRefetchMs,
  });
}

export function runnersQuery(api: Api, organizationId: string) {
  return queryOptions({
    queryKey: runnersQueryKey(organizationId),
    queryFn: () => api.runners(organizationId),
    refetchInterval: runnersRefetchMs,
  });
}

/** How long a request can still be approved, for a person: whole minutes, rounded up. */
export function timeLeft(expiresAt: string, nowEpochMs: number): string {
  const leftMs = Date.parse(expiresAt) - nowEpochMs;
  if (leftMs <= 0) {
    return 'Expired';
  }
  const minutes = Math.ceil(leftMs / 60_000);
  return minutes === 1 ? 'Less than a minute left' : `${String(minutes)} min left`;
}

/** How long a runner's lease still runs, as a timer: minutes and seconds. */
export function leaseLeft(expiresAt: string, nowEpochMs: number): string {
  const seconds = Math.ceil((Date.parse(expiresAt) - nowEpochMs) / 1000);
  if (seconds <= 0) {
    return 'Expired';
  }
  const two = (value: number) => String(value).padStart(2, '0');
  return `${two(Math.floor(seconds / 60))}:${two(seconds % 60)}`;
}

/** How many of the runners are at work, such as `1 of 3`. */
export function workingWords(runners: readonly Runner[]): string {
  const working = runners.filter((runner) => runner.status === 'working').length;
  return `${String(working)} of ${String(runners.length)}`;
}

/** When a runner was last in touch, for a person. */
export function lastSeen(lastSeenAt: string, nowEpochMs: number): string {
  const agoMs = Math.max(0, nowEpochMs - Date.parse(lastSeenAt));
  const minutes = Math.floor(agoMs / 60_000);
  if (minutes < 1) {
    return 'Just now';
  }
  if (minutes < 60) {
    return `${String(minutes)} min ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${String(hours)} h ago`;
  }
  return new Date(lastSeenAt).toLocaleDateString(undefined, { dateStyle: 'medium' });
}

const statusLabels = {
  working: 'Working',
  idle: 'Idle',
  offline: 'Offline',
} as const satisfies Record<Runner['status'], string>;

export function statusLabel(status: Runner['status']): string {
  return statusLabels[status];
}

const problemLabels = {
  sandbox_outdated: 'Its sandbox image must be rebuilt',
} as const satisfies Record<NonNullable<Runner['problem']>, string>;

/** Why a runner takes no jobs, as it said itself; undefined when it said nothing is wrong. */
export function problemLabel(problem: Runner['problem']): string | undefined {
  return problem === null ? undefined : problemLabels[problem];
}

// The server's rules for a code, repeated so most typing mistakes show before sending.
const codeAlphabet = /^[ABCDEFGHJKMNPQRSTVWXYZ2-9]{8}$/;

/** A typed code as the server compares it: without spaces or dashes, in capitals. */
export function normalizePairingCode(code: string): string {
  return code.replace(/[\s-]/g, '').toUpperCase();
}

/** What is wrong with a typed code before sending, if anything. */
export function checkPairingCode(code: string): string | undefined {
  return codeAlphabet.test(normalizePairingCode(code))
    ? undefined
    : 'Enter the 8-character code from the runner’s log, such as KDPW-7QXM.';
}

/**
 * Where to show a refused approval: on the code field, when the code was wrong, or for the whole
 * request, which can then no longer be approved.
 */
export function refusalOfApprove(refusal: Refusal): {
  readonly onCode: boolean;
  readonly message: string;
} {
  switch (refusal.code ?? '') {
    case 'PairingCodeMismatch':
      return {
        onCode: true,
        message: 'That is not the code in the runner’s log. Check it and try again.',
      };
    case 'PairingLocked':
      return {
        onCode: false,
        message: 'Too many wrong codes were typed. Start the runner again to pair it.',
      };
    case 'PairingExpired':
      return {
        onCode: false,
        message: 'This request has expired. Start the runner again to pair it.',
      };
    case 'PairingAlreadyApproved':
    case 'PairingAlreadyClaimed':
      return { onCode: false, message: 'This runner was approved already.' };
    default:
      return { onCode: false, message: 'The runner couldn’t be approved. Try again.' };
  }
}
