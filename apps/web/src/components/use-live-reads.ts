import { useQueryClient, type QueryExecuteOptions, type QueryKey } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import {
  isSignedOutError,
  meQueryKey,
  type MeResult,
  type ProgressRecord,
  type Read,
} from '../api.ts';
import { connectEventSource } from '../live-feed.ts';
import { followSubject } from '../live-subject.ts';
import { connectProgressSource, followProgress, type ProgressState } from '../progress-stream.ts';

function setTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  return () => {
    clearTimeout(timer);
  };
}

/**
 * Sends a person whose session ended to sign-in, through the route that already sends people
 * there and brings them back, never to "Try again".
 */
export function useSignInWhenSignedOut(error: unknown): void {
  const queryClient = useQueryClient();
  const router = useRouter();
  const signedOut = isSignedOutError(error);
  useEffect(() => {
    if (signedOut) {
      queryClient.setQueryData<MeResult>(meQueryKey, { kind: 'signed-out' });
      void router.invalidate();
    }
  }, [signedOut, queryClient, router]);
}

/**
 * Keeps one brief or run current from the organization's live feed once it has been read: each
 * event naming it reads it again through its query.
 */
export function useLiveSubject<Data extends Read<unknown> | null, Key extends QueryKey>(
  organizationId: string,
  subject: { readonly kind: 'brief' | 'run'; readonly id: string },
  query: QueryExecuteOptions<Data, Error, Data, Data, Key>,
  read: Data | undefined,
): void {
  const queryClient = useQueryClient();
  const isRead = read !== undefined && read !== null;
  const { kind, id } = subject;
  // The latest query, read when the feed calls; its key and function are new on every render.
  const latest = useRef(query);
  useEffect(() => {
    latest.current = query;
  });
  useEffect(() => {
    const { queryKey } = latest.current;
    const snapshot: Read<unknown> | null | undefined = isRead
      ? queryClient.getQueryData<Data>(queryKey)
      : undefined;
    if (snapshot === undefined || snapshot === null) {
      return undefined;
    }
    const live = followSubject({
      organizationId,
      afterSeq: snapshot.seq,
      connect: connectEventSource,
      setTimer,
      random: Math.random,
      isAbout: (event) => (kind === 'brief' ? event.briefId === id : event.runId === id),
      read: async () => {
        // Through the query, so a failure shows as any failed read does.
        const again: Read<unknown> | null = await queryClient.query({
          ...latest.current,
          staleTime: 0,
        });
        if (again === null) {
          throw new Error(`The ${kind} no longer exists.`);
        }
        return again.seq;
      },
    });
    return () => {
      live.stop();
    };
  }, [organizationId, kind, id, isRead, queryClient]);
}

/** A job's session as the server streams it, from its first entry, and where the stream is. */
export function useJobProgress(
  job:
    { readonly organizationId: string; readonly runId: string; readonly jobId: string } | undefined,
): { readonly records: readonly ProgressRecord[]; readonly state: ProgressState } {
  const [progress, setProgress] = useState<{
    readonly jobId: string | undefined;
    readonly records: readonly ProgressRecord[];
    readonly state: ProgressState;
  }>({ jobId: undefined, records: [], state: 'connecting' });
  const organizationId = job?.organizationId;
  const runId = job?.runId;
  const jobId = job?.jobId;
  useEffect(() => {
    if (organizationId === undefined || runId === undefined || jobId === undefined) {
      return undefined;
    }
    // Each update names its job, so the first one for a new job replaces the last job's session.
    const follower = followProgress({
      job: { organizationId, runId, jobId },
      connect: connectProgressSource,
      setTimer,
      random: Math.random,
      onRecords: (records) => {
        setProgress((current) =>
          current.jobId === jobId
            ? { ...current, records: [...current.records, ...records] }
            : { jobId, records, state: 'live' },
        );
      },
      onState: (state) => {
        setProgress((current) =>
          current.jobId === jobId ? { ...current, state } : { jobId, records: [], state },
        );
      },
    });
    return () => {
      follower.stop();
    };
  }, [organizationId, runId, jobId]);
  return progress.jobId === jobId
    ? { records: progress.records, state: progress.state }
    : { records: [], state: 'connecting' };
}

/** The time now, updated every second while `ticking`, for elapsed times. */
export function useNow(ticking: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) {
      return undefined;
    }
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1_000);
    return () => {
      clearInterval(timer);
    };
  }, [ticking]);
  return now;
}
