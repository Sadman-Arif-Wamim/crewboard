import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { maxProgressTextBytes, type ProgressEntry } from '@crewboard/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createProgressRecorder,
  progressFlushIntervalMs,
  type ProgressAnswer,
} from './progress.ts';

const message = (text: string): SessionUpdate => ({
  sessionUpdate: 'agent_message_chunk',
  content: { type: 'text', text },
});
const thought = (text: string): SessionUpdate => ({
  sessionUpdate: 'agent_thought_chunk',
  content: { type: 'text', text },
});

function aRecorder(answer: () => ProgressAnswer = () => 'stored') {
  const sent: (readonly ProgressEntry[])[] = [];
  const warnings: string[] = [];
  const recorder = createProgressRecorder({
    send: (entries) => {
      sent.push(entries);
      return Promise.resolve(answer());
    },
    log: { warn: (_details, text) => warnings.push(text) },
  });
  return { recorder, sent, warnings };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createProgressRecorder', () => {
  it('coalesces runs of chunks into one entry each, and sends after the interval', async () => {
    const { recorder, sent } = aRecorder();
    for (const chunk of ['Add', 'ing a ', 'greeting.']) {
      recorder.record(message(chunk));
    }
    recorder.record(thought('Thinking.'));
    recorder.record(message('Done.'));
    expect(sent).toEqual([]);

    await vi.advanceTimersByTimeAsync(progressFlushIntervalMs);

    expect(sent).toEqual([
      [
        { kind: 'message', text: 'Adding a greeting.' },
        { kind: 'thought', text: 'Thinking.' },
        { kind: 'message', text: 'Done.' },
      ],
    ]);
  });

  it('keeps a tool call and its updates as one entry, and only the latest plan', async () => {
    const { recorder, sent } = aRecorder();
    recorder.record({
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      title: 'Write src/greeting.js',
      kind: 'edit',
      status: 'in_progress',
    });
    recorder.record({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
    });
    for (const status of ['pending', 'completed'] as const) {
      recorder.record({
        sessionUpdate: 'plan',
        entries: [{ content: 'Add the module', priority: 'high', status }],
      });
    }
    recorder.record({ sessionUpdate: 'current_mode_update', currentModeId: 'example' });
    await recorder.close();

    expect(sent).toEqual([
      [
        {
          kind: 'tool_call',
          id: 'call-1',
          title: 'Write src/greeting.js',
          tool: 'edit',
          status: 'completed',
        },
        {
          kind: 'plan',
          entries: [{ content: 'Add the module', priority: 'high', status: 'completed' }],
        },
      ],
    ]);
  });

  it('starts a new entry when one reaches the size limit, and sends early when much waits', async () => {
    const { recorder, sent } = aRecorder();
    // Five entries' worth of text, 40 KiB: more than the early-send threshold.
    for (let n = 0; n < 40; n += 1) {
      recorder.record(message('é'.repeat(512)));
    }
    await vi.advanceTimersByTimeAsync(0);
    const entries = sent.flat();
    expect(entries.length).toBeGreaterThanOrEqual(4);
    for (const entry of entries) {
      expect(
        entry.kind === 'message' && Buffer.byteLength(entry.text) <= maxProgressTextBytes,
      ).toBe(true);
    }
  });

  it('sends the runner’s decisions in their place among the agent’s words', async () => {
    const { recorder, sent } = aRecorder();
    const refused = {
      tool: 'execute',
      decision: 'refused',
      reason: 'commands_not_allowed',
    } as const;
    recorder.record(message('Running the tests.'));
    recorder.decided({ kind: 'permission', title: 'x'.repeat(600), ...refused });
    recorder.record(message('Going on without.'));
    await recorder.close();
    recorder.decided({ kind: 'permission', title: 'Too late', ...refused });
    expect(sent).toEqual([
      [
        { kind: 'message', text: 'Running the tests.' },
        { kind: 'permission', title: 'x'.repeat(512), ...refused },
        { kind: 'message', text: 'Going on without.' },
      ],
    ]);
  });

  it('stops sending once the job holds as much progress as it may, saying so once', async () => {
    const { recorder, sent, warnings } = aRecorder(() => 'limit-reached');
    recorder.record(message('First.'));
    await vi.advanceTimersByTimeAsync(progressFlushIntervalMs);
    recorder.record(message('Second.'));
    await recorder.close();
    expect(sent).toHaveLength(1);
    expect(warnings).toEqual(['the job holds as much progress as it may; no more is sent']);
  });

  it('drops a batch it cannot send, and goes on', async () => {
    let calls = 0;
    const { recorder, sent, warnings } = aRecorder(() => {
      calls += 1;
      if (calls === 1) {
        throw new Error('example network failure');
      }
      return 'stored';
    });
    recorder.record(message('First.'));
    await vi.advanceTimersByTimeAsync(progressFlushIntervalMs);
    recorder.record(message('Second.'));
    await recorder.close();
    expect(sent).toHaveLength(2);
    expect(warnings).toEqual(['could not send a progress batch']);
  });
});
