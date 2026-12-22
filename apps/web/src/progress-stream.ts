import type { paths } from '@crewboard/sdk';
import type { ProgressEntry, ProgressRecord } from './api.ts';
import {
  backoffMs,
  reconnectBaseMs,
  reconnectMaxMs,
  refusedRetryBaseMs,
  refusedRetryMaxMs,
} from './live-feed.ts';

// The board follows one job's progress stream (ADR 0038): what the agent really reported, entry by
// entry, from its first. It shows only what the server sent, and stops once the server says the
// job has ended. Every entry is written by an agent: the board shows it only as text.

/** Entries that arrive together are handed over at most this often, so a long replay renders once. */
export const progressFlushMs = 50;

const streamPath =
  '/v1/orgs/{org_id}/runs/{run_id}/jobs/{job_id}/progress/stream' satisfies keyof paths;

/** The job's stream, starting after `afterSeq`; 0 starts from its first entry. */
export function progressStreamUrl(
  job: { readonly organizationId: string; readonly runId: string; readonly jobId: string },
  afterSeq: number,
): string {
  const path = streamPath
    .replace('{org_id}', encodeURIComponent(job.organizationId))
    .replace('{run_id}', encodeURIComponent(job.runId))
    .replace('{job_id}', encodeURIComponent(job.jobId));
  return `${path}?after=${String(afterSeq)}`;
}

type ToolCall = Extract<ProgressEntry, { kind: 'tool_call' }>;
type Permission = Extract<ProgressEntry, { kind: 'permission' }>;
type PlanItem = Extract<ProgressEntry, { kind: 'plan' }>['entries'][number];

const toolKinds: readonly ToolCall['tool'][] = [
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
];
const toolStatuses: readonly ToolCall['status'][] = [
  'pending',
  'in_progress',
  'completed',
  'failed',
];
const decisions: readonly Permission['decision'][] = ['allowed', 'refused'];
const refusalReasons: readonly NonNullable<Permission['reason']>[] = [
  'outside_workspace',
  'path_not_allowed',
  'file_changes_not_allowed',
  'commands_not_allowed',
  'network_not_allowed',
  'unknown_kind',
  'no_allow_once',
];
const planStatuses: readonly PlanItem['status'][] = ['pending', 'in_progress', 'completed'];
const priorities: readonly PlanItem['priority'][] = ['high', 'medium', 'low'];

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `value` as one of `allowed`, or undefined if it is none of them. */
function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return allowed.find((candidate) => candidate === value);
}

/** An entry as the server sends it, or undefined if it is not one this board can show. */
function parseEntry(value: unknown): ProgressEntry | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  switch (value['kind']) {
    case 'message':
    case 'thought': {
      const text = value['text'];
      return typeof text === 'string' ? { kind: value['kind'], text } : undefined;
    }
    case 'tool_call': {
      const { id, title } = value;
      const tool = oneOf(value['tool'], toolKinds);
      const status = oneOf(value['status'], toolStatuses);
      if (
        typeof id !== 'string' ||
        typeof title !== 'string' ||
        tool === undefined ||
        status === undefined
      ) {
        return undefined;
      }
      return { kind: 'tool_call', id, title, tool, status };
    }
    case 'permission': {
      const { title } = value;
      const tool = oneOf(value['tool'], toolKinds);
      const decision = oneOf(value['decision'], decisions);
      const reason = value['reason'] === null ? null : oneOf(value['reason'], refusalReasons);
      if (
        typeof title !== 'string' ||
        tool === undefined ||
        decision === undefined ||
        reason === undefined
      ) {
        return undefined;
      }
      return { kind: 'permission', title, tool, decision, reason };
    }
    case 'plan': {
      const entries = value['entries'];
      if (!Array.isArray(entries)) {
        return undefined;
      }
      const parsed: PlanItem[] = [];
      for (const entry of entries) {
        if (!isRecord(entry) || typeof entry['content'] !== 'string') {
          return undefined;
        }
        const status = oneOf(entry['status'], planStatuses);
        const priority = oneOf(entry['priority'], priorities);
        if (status === undefined || priority === undefined) {
          return undefined;
        }
        parsed.push({ content: entry['content'], status, priority });
      }
      return { kind: 'plan', entries: parsed };
    }
    default:
      return undefined;
  }
}

/** A frame's `data`, or undefined if it is not a progress record. */
export function parseProgressRecord(data: string): ProgressRecord | undefined {
  let body: unknown;
  try {
    body = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isRecord(body)) {
    return undefined;
  }
  const { seq, recorded_at: recordedAt } = body;
  const entry = parseEntry(body['entry']);
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
    return undefined;
  }
  if (typeof recordedAt !== 'string' || entry === undefined) {
    return undefined;
  }
  return { seq, recorded_at: recordedAt, entry };
}

/** What a progress connection reports; `onDone` means the job ended and every entry was sent. */
export interface ProgressHandlers {
  readonly onOpen: () => void;
  readonly onMessage: (data: string) => void;
  readonly onDone: () => void;
  /** `closedForGood` means the browser will not reconnect by itself: the request was refused. */
  readonly onError: (closedForGood: boolean) => void;
}

export type ConnectProgress = (
  url: string,
  handlers: ProgressHandlers,
) => { readonly close: () => void };

/** Opens a job's stream with the browser's `EventSource`. */
export const connectProgressSource: ConnectProgress = (url, handlers) => {
  const source = new EventSource(url);
  source.addEventListener('open', () => {
    handlers.onOpen();
  });
  source.addEventListener('message', (event) => {
    handlers.onMessage(typeof event.data === 'string' ? event.data : '');
  });
  source.addEventListener('done', () => {
    handlers.onDone();
  });
  source.addEventListener('error', () => {
    handlers.onError(source.readyState === EventSource.CLOSED);
  });
  return {
    close: () => {
      source.close();
    },
  };
};

/** Whether the stream is connecting, sending, waiting to reconnect, or over because the job ended. */
export type ProgressState = 'connecting' | 'live' | 'reconnecting' | 'ended';

export interface FollowProgressOptions {
  readonly job: { readonly organizationId: string; readonly runId: string; readonly jobId: string };
  readonly connect: ConnectProgress;
  /** Calls `callback` after `delayMs`; the function it returns cancels that. */
  readonly setTimer: (callback: () => void, delayMs: number) => () => void;
  /** A number in [0, 1), for jitter. */
  readonly random: () => number;
  /** New entries, in order, each after the last one handed over. */
  readonly onRecords: (records: readonly ProgressRecord[]) => void;
  readonly onState: (state: ProgressState) => void;
}

/**
 * Follows a job's progress from its first entry until the job ends or `stop`. A dropped or
 * refused stream is reopened, after a backoff, after the last entry received, so nothing is shown
 * twice or skipped.
 */
export function followProgress(options: FollowProgressOptions): { readonly stop: () => void } {
  let connection: { readonly close: () => void } | undefined;
  let stopped = false;
  let lastSeq = 0;
  let drops = 0;
  let refusals = 0;
  let buffered: ProgressRecord[] = [];
  let cancelFlush: (() => void) | undefined;
  let cancelRetry: (() => void) | undefined;

  function flush(): void {
    cancelFlush?.();
    cancelFlush = undefined;
    if (buffered.length > 0) {
      const records = buffered;
      buffered = [];
      options.onRecords(records);
    }
  }

  function disconnect(): void {
    cancelRetry?.();
    cancelRetry = undefined;
    connection?.close();
    connection = undefined;
  }

  function open(): void {
    disconnect();
    options.onState('connecting');
    connection = options.connect(progressStreamUrl(options.job, lastSeq), {
      onOpen: () => {
        drops = 0;
        refusals = 0;
        options.onState('live');
      },
      onMessage: (data) => {
        const record = parseProgressRecord(data);
        // Only an entry after the last one: a replay after a reconnect never shows one twice.
        if (record === undefined || record.seq <= lastSeq) {
          return;
        }
        lastSeq = record.seq;
        buffered.push(record);
        cancelFlush ??= options.setTimer(flush, progressFlushMs);
      },
      onDone: () => {
        flush();
        disconnect();
        stopped = true;
        options.onState('ended');
      },
      onError: (closedForGood) => {
        disconnect();
        flush();
        options.onState('reconnecting');
        const delayMs = closedForGood
          ? backoffMs(refusals++, refusedRetryBaseMs, refusedRetryMaxMs, options.random)
          : backoffMs(drops++, reconnectBaseMs, reconnectMaxMs, options.random);
        cancelRetry = options.setTimer(() => {
          cancelRetry = undefined;
          if (!stopped) {
            open();
          }
        }, delayMs);
      },
    });
  }

  open();
  return {
    stop: () => {
      stopped = true;
      cancelFlush?.();
      cancelFlush = undefined;
      buffered = [];
      disconnect();
    },
  };
}
