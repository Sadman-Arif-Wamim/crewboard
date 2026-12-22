// Forwards an agent's session to the server as the job's progress (P1-25), coalesced: a run of
// message chunks becomes one entry, a run of thought chunks another, a tool call and its updates
// one entry, and a plan only its latest version; other updates are dropped. Batches go out every
// couple of seconds, sooner when much is waiting, and at the end. Progress is best effort: a
// batch the server refuses is dropped, and once the job holds as much as it may, nothing more
// is sent. The run never waits on it.
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import {
  maxPlanEntries,
  maxPlanEntryLength,
  maxProgressBatchBytes,
  maxProgressEntriesPerBatch,
  maxProgressTextBytes,
  maxProgressTitleLength,
  progressEntryBytes,
  type ProgressEntry,
} from '@crewboard/domain';

/** How long progress waits before it is sent. */
export const progressFlushIntervalMs = 2_000;
/** How much waiting progress sends a batch at once, without waiting for the interval. */
export const progressFlushBytes = 32 * 1024;

/** What sending a batch got. `refused`: the server would not take it, or could not be reached. */
export type ProgressAnswer = 'stored' | 'limit-reached' | 'lost' | 'refused';

export interface ProgressDeps {
  send(entries: readonly ProgressEntry[]): Promise<ProgressAnswer>;
  readonly log: { warn(details: Record<string, unknown>, message: string): void };
}

/** What the runner answered when the agent asked for something. */
export type PermissionEntry = Extract<ProgressEntry, { kind: 'permission' }>;

export interface ProgressRecorder {
  record(update: SessionUpdate): void;
  /** Records a decision of the runner's own on a request of the agent's (ADR 0044). */
  decided(entry: PermissionEntry): void;
  /** Sends what is waiting, and stops; resolves once every batch has been answered. */
  close(): Promise<void>;
}

type ToolCallEntry = Extract<ProgressEntry, { kind: 'tool_call' }>;

/** `text` cut to at most `maxBytes` of UTF-8, at a character boundary; and the rest. */
function splitAtBytes(text: string, maxBytes: number): [string, string] {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return [text, ''];
  }
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) {
      break;
    }
    bytes += size;
    end += char.length;
  }
  return [text.slice(0, end), text.slice(end)];
}

export function createProgressRecorder(deps: ProgressDeps): ProgressRecorder {
  let waiting: ProgressEntry[] = [];
  let waitingBytes = 0;
  /** Each tool call's latest state, so an update that names only its status can be whole. */
  const toolCalls = new Map<string, ToolCallEntry>();
  let timer: NodeJS.Timeout | undefined;
  let sending: Promise<void> = Promise.resolve();
  let stopped = false;
  let closed = false;

  const recount = () => {
    waitingBytes = waiting.reduce((sum, entry) => sum + progressEntryBytes(entry), 0);
  };

  /** Splits what is waiting into batches within the per-batch limits. */
  function batches(entries: readonly ProgressEntry[]): ProgressEntry[][] {
    const result: ProgressEntry[][] = [];
    let batch: ProgressEntry[] = [];
    let bytes = 0;
    for (const entry of entries) {
      const size = progressEntryBytes(entry);
      if (batch.length === maxProgressEntriesPerBatch || bytes + size > maxProgressBatchBytes) {
        result.push(batch);
        batch = [];
        bytes = 0;
      }
      batch.push(entry);
      bytes += size;
    }
    if (batch.length > 0) {
      result.push(batch);
    }
    return result;
  }

  async function sendAll(entries: readonly ProgressEntry[]): Promise<void> {
    for (const batch of batches(entries)) {
      if (stopped) {
        return;
      }
      try {
        const answer = await deps.send(batch);
        if (answer === 'limit-reached') {
          stopped = true;
          deps.log.warn({}, 'the job holds as much progress as it may; no more is sent');
        } else if (answer === 'lost') {
          stopped = true;
        } else if (answer === 'refused') {
          deps.log.warn({ entries: batch.length }, 'the server refused a progress batch');
        }
      } catch (error) {
        deps.log.warn({ err: error }, 'could not send a progress batch');
      }
    }
  }

  function flush(): void {
    clearTimeout(timer);
    timer = undefined;
    if (waiting.length === 0) {
      return;
    }
    const entries = waiting;
    waiting = [];
    waitingBytes = 0;
    sending = sending.then(() => sendAll(entries));
  }

  function changed(): void {
    recount();
    if (waitingBytes >= progressFlushBytes) {
      flush();
    } else {
      timer ??= setTimeout(flush, progressFlushIntervalMs);
    }
  }

  /** Adds text to the run of its kind, starting a new entry when the current one is full. */
  function appendText(kind: 'message' | 'thought', text: string): void {
    let rest = text;
    while (rest !== '') {
      const last = waiting.at(-1);
      if (last?.kind === kind) {
        const room = maxProgressTextBytes - Buffer.byteLength(last.text, 'utf8');
        const [head, tail] = splitAtBytes(rest, room);
        if (head !== '') {
          waiting[waiting.length - 1] = { kind, text: last.text + head };
          rest = tail;
          continue;
        }
      }
      const [head, tail] = splitAtBytes(rest, maxProgressTextBytes);
      waiting.push({ kind, text: head });
      rest = tail;
    }
  }

  function recordToolCall(entry: ToolCallEntry): void {
    toolCalls.set(entry.id, entry);
    const index = waiting.findIndex((other) => other.kind === 'tool_call' && other.id === entry.id);
    if (index === -1) {
      waiting.push(entry);
    } else {
      waiting[index] = entry;
    }
  }

  function record(update: SessionUpdate): void {
    if (stopped || closed) {
      return;
    }
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
        if (update.content.type !== 'text' || update.content.text === '') {
          return;
        }
        appendText(
          update.sessionUpdate === 'agent_message_chunk' ? 'message' : 'thought',
          update.content.text,
        );
        break;
      case 'tool_call':
        recordToolCall({
          kind: 'tool_call',
          id: update.toolCallId.slice(0, 128),
          title: update.title.slice(0, maxProgressTitleLength),
          tool: update.kind ?? 'other',
          status: update.status ?? 'pending',
        });
        break;
      case 'tool_call_update': {
        const id = update.toolCallId.slice(0, 128);
        const known = toolCalls.get(id);
        recordToolCall({
          kind: 'tool_call',
          id,
          title: (update.title ?? known?.title ?? '').slice(0, maxProgressTitleLength),
          tool: update.kind ?? known?.tool ?? 'other',
          status: update.status ?? known?.status ?? 'pending',
        });
        break;
      }
      case 'plan': {
        const plan: ProgressEntry = {
          kind: 'plan',
          entries: update.entries.slice(0, maxPlanEntries).map((entry) => ({
            content: entry.content.slice(0, maxPlanEntryLength),
            status: entry.status,
            priority: entry.priority,
          })),
        };
        waiting = [...waiting.filter((entry) => entry.kind !== 'plan'), plan];
        break;
      }
      // Everything else says nothing about the work: the person's own messages, modes,
      // commands, usage and the rest are not forwarded.
      case 'user_message_chunk':
      case 'plan_update':
      case 'plan_removed':
      case 'available_commands_update':
      case 'current_mode_update':
      case 'config_option_update':
      case 'session_info_update':
      case 'usage_update':
      case 'notice':
      case 'compaction_update':
      case 'compaction_summary_chunk':
      case 'subagent_update':
      case 'session_message':
      case 'session_message_chunk':
        return;
    }
    // A tool call's ID can be empty, which the server refuses: such calls are not kept.
    waiting = waiting.filter((entry) => entry.kind !== 'tool_call' || entry.id !== '');
    changed();
  }

  function decided(entry: PermissionEntry): void {
    if (stopped || closed) {
      return;
    }
    waiting.push({ ...entry, title: entry.title.slice(0, maxProgressTitleLength) });
    changed();
  }

  return {
    record,
    decided,
    close: async () => {
      closed = true;
      flush();
      await sending;
    },
  };
}
