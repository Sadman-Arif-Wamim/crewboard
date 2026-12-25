// What the run view shows (ADR 0038): each job's stage, who holds it and for how long, its trace,
// and its session as the agent reported it. Everything the agent wrote is untrusted: these
// functions only arrange it, and the page shows it as text.
import { queryOptions } from '@tanstack/react-query';
import { formatWhen } from './ticket-detail.ts';
import type { Api, ProgressEntry, ProgressRecord, Run, RunJob } from './api.ts';

export function runQueryKey(organizationId: string, runId: string) {
  return ['run', organizationId, runId] as const;
}

/**
 * How often a run is read again while its newest job waits: a runner that starts offering the
 * engine it needs, or is paired, makes no event about the run.
 */
export const waitingRunRefetchMs = 15_000;

/** A run and its jobs, with the seq it was read at. */
export function runQuery(api: Api, organizationId: string, runId: string) {
  return queryOptions({
    queryKey: runQueryKey(organizationId, runId),
    queryFn: () => api.run(organizationId, runId),
    refetchInterval: ({ state }) =>
      state.data?.value.jobs.at(-1)?.status === 'queued' ? waitingRunRefetchMs : false,
  });
}

/**
 * The run may have work to download: a job of it succeeded, so its branch was pushed if the agent
 * changed anything. A planner's run changes nothing.
 */
export function mayHaveWork(run: Pick<Run, 'subject' | 'jobs'>): boolean {
  return (
    run.subject.kind === 'ticket' &&
    run.jobs.some((job) => job.status === 'completed' && job.outcome === 'succeeded')
  );
}

/** The run's newest job: the attempt being made, or the last one made. */
export function latestJob(run: Run): RunJob | undefined {
  return run.jobs.at(-1);
}

/** Whether a job may still report progress. */
export function isJobOpen(job: RunJob): boolean {
  return job.status === 'queued' || job.status === 'leased';
}

/**
 * What a finished session's log says when it holds no entries: that retention removed them and
 * when, or that the agent reported nothing. Undefined while the job is open or has entries.
 */
export function prunedProgressNotice(job: RunJob | undefined): string | undefined {
  if (job === undefined || job.status === 'queued' || job.status === 'leased') {
    return undefined;
  }
  return job.progress_pruned_at === null
    ? undefined
    : `The session entries of this job were removed on ${formatWhen(job.progress_pruned_at)} to limit storage.`;
}

/** A duration for people: "45 s", "3 min 12 s", "2 h 5 min". */
export function durationWords(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  if (seconds < 60) {
    return `${String(seconds)} s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${String(minutes)} min ${String(seconds % 60)} s`;
  }
  return `${String(Math.floor(minutes / 60))} h ${String(minutes % 60)} min`;
}

export interface JobWords {
  /** Its state, in a few words. */
  readonly state: string;
  /** Who holds or held it, or what it waits for. */
  readonly holder: string;
  /** How long it has run or ran, from its lease; undefined before it was leased. */
  readonly elapsed: string | undefined;
}

/** A job as the run view describes it, at `nowEpochMs`. */
export function jobWords(job: RunJob, nowEpochMs: number): JobWords {
  const since = (leasedAt: string | null, until: number) =>
    leasedAt === null ? undefined : durationWords(until - Date.parse(leasedAt));
  switch (job.status) {
    case 'queued':
      return { state: 'Queued', holder: waitingWords(job.waiting_for), elapsed: undefined };
    case 'leased':
      return {
        state: 'Running',
        holder: job.runner.name,
        elapsed: since(job.leased_at, nowEpochMs),
      };
    case 'completed':
      return {
        state: outcomeWords[job.outcome],
        holder: 'Finished',
        elapsed: since(job.leased_at, Date.parse(job.completed_at)),
      };
    case 'abandoned':
      return {
        state: 'Abandoned',
        holder:
          job.reason === 'superseded' && job.leased_at === null
            ? 'No runner started it'
            : abandonedWords[job.reason],
        elapsed: since(job.leased_at, Date.parse(job.abandoned_at)),
      };
  }
}

/** What a queued job waits for: a runner, and which engines it must have when none has any. */
export function waitingWords(engines: readonly string[] | null): string {
  return engines === null
    ? 'Waiting for a runner'
    : `Waiting for a runner with: ${engines.join(' or ')}`;
}

/** The engine that runs or ran a job. */
export function engineWords(job: RunJob): string {
  return job.status === 'queued' ? 'Not chosen yet' : (job.engine ?? 'Not recorded');
}

/** The version of the role's contract a job ran with. */
export function contractWords(job: RunJob): string {
  return job.status === 'queued'
    ? 'Not chosen yet'
    : job.contract_version === null
      ? 'Not recorded'
      : `Version ${String(job.contract_version)}`;
}

/**
 * How many of the agent's requests were allowed and refused, from the job's result. The session's
 * log holds only so many entries, so a refusal may be counted here and not shown there.
 */
export function permissionWords(job: RunJob): string {
  if (isJobOpen(job)) {
    return 'Counted when the job ends';
  }
  return job.status === 'completed' && job.permissions !== null
    ? `${String(job.permissions.allowed)} allowed, ${String(job.permissions.refused)} refused`
    : 'Not recorded';
}

const outcomeWords: Record<Extract<RunJob, { status: 'completed' }>['outcome'], string> = {
  succeeded: 'Succeeded',
  failed: 'Failed',
};

const abandonedWords: Record<Extract<RunJob, { status: 'abandoned' }>['reason'], string> = {
  lease_expired: 'Its runner stopped answering',
  superseded: 'Another attempt replaced it',
};

/** The trace link, only when it is an http or https URL; anything else is no link at all. */
export function safeTraceUrl(url: string | null): string | undefined {
  if (url === null) {
    return undefined;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

type ToolCall = Extract<ProgressEntry, { kind: 'tool_call' }>;
type Permission = Extract<ProgressEntry, { kind: 'permission' }>;

/** One line of a session: an entry, or a tool call at its latest report. */
export type ProgressRow =
  | { readonly key: string; readonly kind: 'message' | 'thought'; readonly text: string }
  | {
      readonly key: string;
      readonly kind: 'tool_call';
      readonly title: string;
      readonly tool: ToolCall['tool'];
      readonly status: ToolCall['status'];
    }
  | ({ readonly key: string } & Permission)
  | {
      readonly key: string;
      readonly kind: 'plan';
      readonly entries: Extract<ProgressEntry, { kind: 'plan' }>['entries'];
    };

/**
 * A session's lines in order. A tool call is reported again as it runs, under the same ID: it
 * keeps the place of its first report and shows its latest status, and its latest title unless
 * that is empty.
 */
export function progressRows(records: readonly ProgressRecord[]): readonly ProgressRow[] {
  const rows: ProgressRow[] = [];
  const toolRowAt = new Map<string, number>();
  for (const { seq, entry } of records) {
    const key = String(seq);
    switch (entry.kind) {
      case 'message':
      case 'thought':
        rows.push({ key, kind: entry.kind, text: entry.text });
        break;
      case 'tool_call': {
        const at = toolRowAt.get(entry.id);
        const earlier = at === undefined ? undefined : rows[at];
        if (at !== undefined && earlier?.kind === 'tool_call') {
          rows[at] = {
            ...earlier,
            title: entry.title === '' ? earlier.title : entry.title,
            tool: entry.tool,
            status: entry.status,
          };
        } else {
          toolRowAt.set(entry.id, rows.length);
          rows.push({
            key,
            kind: 'tool_call',
            title: entry.title,
            tool: entry.tool,
            status: entry.status,
          });
        }
        break;
      }
      case 'permission':
        rows.push({ key, ...entry });
        break;
      case 'plan':
        rows.push({ key, kind: 'plan', entries: entry.entries });
        break;
    }
  }
  return rows;
}

/** A tool call's status, in words. */
export const toolStatusWords: Record<ToolCall['status'], string> = {
  pending: 'Pending',
  in_progress: 'Running',
  completed: 'Done',
  failed: 'Failed',
};

/** Why the runner refused a request, in words. */
export const refusalWords: Record<NonNullable<Permission['reason']>, string> = {
  outside_workspace: 'outside the workspace',
  path_not_allowed: 'a path the agent may not use',
  file_changes_not_allowed: 'this role may not change files',
  commands_not_allowed: 'this role may not run commands',
  network_not_allowed: 'this role may not use the network',
  unknown_kind: 'it did not say what it would do',
  no_allow_once: 'it could not be allowed just once',
};
