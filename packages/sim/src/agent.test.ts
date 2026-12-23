// The simulated agent, driven by an in-memory ACP client: the official library's ClientApp,
// connected to the agent with no transport between them.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  client,
  PROTOCOL_VERSION,
  type ClientContext,
  type SessionUpdate,
  type StopReason,
} from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';
import { createSimAgent, simAgentInfo, chunksOf } from './agent.ts';
import { builtInScripts } from './built-in-scripts.ts';
import { parseScriptCatalogue, type ScriptCatalogue } from './script.ts';
import { playSession } from './testing.ts';
import { createSeededRandom } from '@crewboard/kernel/testing';

const cwd = join('/', 'workspace', 'example');

function catalogue(input: readonly unknown[]): ScriptCatalogue {
  const parsed = parseScriptCatalogue(input);
  if (!parsed.ok) {
    throw new Error(parsed.error.message);
  }
  return parsed.value;
}

/** What one prompt turn produced, as the client saw it. */
interface Turn {
  readonly updates: readonly SessionUpdate[];
  readonly stopReason: StopReason;
  readonly writes: readonly { readonly path: string; readonly content: string }[];
}

interface RunOptions {
  readonly scripts?: ScriptCatalogue;
  readonly seed?: number;
  /** Whether the client offers fs.writeTextFile; it does unless false. */
  readonly canWrite?: boolean;
  /** Sends session/cancel when the first file is written. */
  readonly cancelOnWrite?: boolean;
}

/** Initializes, opens a session and sends one prompt; answers what the turn produced. */
async function runPrompt(prompt: string, options: RunOptions = {}): Promise<Turn> {
  const writes: { path: string; content: string }[] = [];
  const app = client().onRequest('fs/write_text_file', async ({ params, agent }) => {
    writes.push({ path: params.path, content: params.content });
    if (options.cancelOnWrite === true) {
      await agent.notify('session/cancel', { sessionId: params.sessionId });
    }
    return {};
  });
  const agentApp = createSimAgent({
    scripts: options.scripts ?? builtInScripts(),
    seed: options.seed ?? 7,
  });
  return app.connectWith(agentApp, async (context: ClientContext) => {
    const initialized = await context.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: options.canWrite ?? true } },
    });
    expect(initialized).toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: simAgentInfo,
    });
    const session = await context.buildSession(cwd).start();
    const answered = session.prompt(prompt);
    const updates: SessionUpdate[] = [];
    for (;;) {
      const message = await session.nextUpdate();
      if (message.kind === 'stop') {
        await answered;
        return { updates, stopReason: message.stopReason, writes };
      }
      updates.push(message.update);
    }
  });
}

/** The text of a turn's chunks of one kind, joined. */
const textOf = (turn: Turn, kind: 'agent_message_chunk' | 'agent_thought_chunk') =>
  turn.updates
    .flatMap((update) =>
      update.sessionUpdate === kind && update.content.type === 'text' ? [update.content.text] : [],
    )
    .join('');

describe('createSimAgent', () => {
  it('plays the script a prompt names: thoughts, messages, a file write and its end reason', async () => {
    const turn = await runPrompt('Add a greeting, please.\nscript: add-greeting');
    const script = builtInScripts().get('add-greeting');
    if (script === undefined) {
      throw new Error('Expected the add-greeting script.');
    }
    expect(turn.stopReason).toBe(script.end);
    const kinds = [...new Set(turn.updates.map((update) => update.sessionUpdate))];
    expect(kinds).toEqual([
      'agent_thought_chunk',
      'agent_message_chunk',
      'tool_call',
      'tool_call_update',
    ]);
    const thoughts = script.steps.flatMap((step) => (step.kind === 'thought' ? [step.text] : []));
    const messages = script.steps.flatMap((step) => (step.kind === 'message' ? [step.text] : []));
    expect(textOf(turn, 'agent_thought_chunk')).toBe(thoughts.join(''));
    expect(textOf(turn, 'agent_message_chunk')).toBe(messages.join(''));
    const write = script.steps.find((step) => step.kind === 'write_file');
    expect(turn.writes).toEqual([{ path: join(cwd, write?.path ?? ''), content: write?.content }]);
  });

  it('reports a write as an edit tool call, completed with its diff', async () => {
    const turn = await runPrompt('script: add-greeting');
    const calls = turn.updates.filter(
      (update) =>
        update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update',
    );
    const path = join(cwd, 'src', 'greeting.js');
    expect(calls).toMatchObject([
      { sessionUpdate: 'tool_call', kind: 'edit', status: 'in_progress', locations: [{ path }] },
      { sessionUpdate: 'tool_call_update', status: 'completed', content: [{ type: 'diff', path }] },
    ]);
    expect(calls[0]).toHaveProperty('toolCallId', calls[1]?.toolCallId);
  });

  it('ends with a refusal when the script says so', async () => {
    expect((await runPrompt('script: refuse')).stopReason).toBe('refusal');
  });

  it('fails clearly on an unknown script ID, listing the known ones', async () => {
    await expect(runPrompt('script: no-such-script')).rejects.toThrow(
      'no script has the ID "no-such-script". Known scripts: add-greeting, demo-command, demo-conversation, demo-farewell, demo-farewell-plan, demo-names, demo-plan, demo-readme, plan-brief, refuse, work-ticket.',
    );
  });

  it('fails clearly on a prompt that names no script', async () => {
    await expect(runPrompt('Just do something.')).rejects.toThrow('the prompt names no script');
  });

  it('refuses a script that writes files to a client that cannot write them', async () => {
    await expect(runPrompt('script: add-greeting', { canWrite: false })).rejects.toThrow(
      'did not offer fs.writeTextFile',
    );
    // A script that writes nothing needs no file system.
    expect((await runPrompt('script: refuse', { canWrite: false })).stopReason).toBe('refusal');
  });

  it('stops a turn the client cancels, with cancelled, before its next step', async () => {
    const turn = await runPrompt('script: add-greeting', { cancelOnWrite: true });
    expect(turn.stopReason).toBe('cancelled');
    // The write finished; the message after it never started.
    expect(turn.updates.at(-1)).toMatchObject({
      sessionUpdate: 'tool_call_update',
      status: 'completed',
    });
  });

  it('plays a script from any catalogue', async () => {
    const scripts = catalogue([
      { id: 'say-hello', steps: [{ kind: 'message', text: 'Hello.' }], end: 'max_tokens' },
    ]);
    const turn = await runPrompt('script: say-hello', { scripts });
    expect(textOf(turn, 'agent_message_chunk')).toBe('Hello.');
    expect(turn.stopReason).toBe('max_tokens');
  });
});

describe('a script with variants', () => {
  const parsed = parseScriptCatalogue([
    {
      id: 'vary',
      steps: [{ kind: 'write_file', path: 'out.txt', content: 'later' }],
      first_attempt: [{ kind: 'write_file', path: 'out.txt', content: 'first' }],
      qa: [{ kind: 'write_file', path: 'out.txt', content: 'qa' }],
      end: 'end_turn',
    },
  ]);

  it.each([
    ['build', 1, 'first'],
    ['build', 2, 'later'],
    ['qa', 1, 'qa'],
    [undefined, undefined, 'later'],
  ])('plays for stage %s, attempt %s, its own steps', async (stage, attempt, content) => {
    if (!parsed.ok) {
      throw new Error(parsed.error.message);
    }
    const played = await playSession({
      prompt: 'script: vary',
      cwd: join(tmpdir(), 'crewboard-sim-variants'),
      mcpServers: [],
      meta: { 'crewboard/stage': stage, 'crewboard/attempt': attempt },
      scripts: parsed.value,
    });
    expect(played.writes.map((write) => write.content)).toEqual([content]);
  });
});

describe('chunksOf', () => {
  it('splits text into pieces of whole code points that join back into it', () => {
    const text = 'A greeting 👋 for everyone, in pieces the seed decides.';
    const chunks = chunksOf(text, createSeededRandom(3));
    expect(chunks.join('')).toBe(text);
    expect(chunks.every((chunk) => chunk.length > 0 && !/[\uD800-\uDBFF]$/.test(chunk))).toBe(true);
  });

  it('splits the same text the same way for the same seed', () => {
    const text = 'The same text, split twice with one seed.';
    expect(chunksOf(text, createSeededRandom(9))).toEqual(chunksOf(text, createSeededRandom(9)));
  });
});
