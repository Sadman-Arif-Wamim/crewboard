// The agent session against real programs: the simulated agent over stdio, and programs that
// misbehave.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { plannerPromptFor, promptFor, runAgent, type AgentRunOptions } from './agent-session.ts';
import { createLogger } from './logger.ts';
import { createProgressRecorder } from './progress.ts';
import { allowlistedEnvironment } from './programs.ts';

const simulatedAgent = fileURLToPath(import.meta.resolve('@crewboard/sim/stdio'));
/** Shaped like a token, and no token. */
const signature = 'example-signature-that-signs-nothing';
const token = `eyExampleHeader.eyExamplePayload.${signature}`;
let workspace: string;
let updates: SessionUpdate[];

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'crewboard-agent-session-'));
  updates = [];
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function options(overrides: Partial<AgentRunOptions> = {}): AgentRunOptions {
  return {
    command: [process.execPath, simulatedAgent, '--seed', '3'],
    env: allowlistedEnvironment(process.env),
    workspace,
    prompt: promptFor(
      {
        title: 'Add a greeting',
        description: 'script: add-greeting',
        lane: 'backend',
        notes: null,
      },
      'build',
    ),
    job: { stage: 'build', attempt: 1 },
    tools: { url: 'http://127.0.0.1:9/v1/orgs/example/mcp', token },
    log: { warn: () => undefined },
    startTimeoutMs: 20_000,
    turnTimeoutMs: 20_000,
    progress: { record: (update) => updates.push(update) },
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe('promptFor', () => {
  const ticket = { title: 'Add a greeting', description: 'Greet by name.', lane: 'backend' };

  it('asks a QA stage to check the work, and any other to do it', () => {
    expect(promptFor({ ...ticket, notes: null }, 'build')).toContain('Make the change the ticket');
    expect(promptFor({ ...ticket, notes: null }, 'qa')).toContain('You are checking the work');
  });

  it('holds what the last check reported in a block of its own, and no block without one', () => {
    expect(promptFor({ ...ticket, notes: 'not ok 1 - greets' }, 'build')).toContain(
      '<report>\nnot ok 1 - greets\n</report>',
    );
    expect(promptFor({ ...ticket, notes: null }, 'build')).not.toContain('<report>');
  });
});

describe('plannerPromptFor', () => {
  it('asks for a plan through propose_plan, with the brief in a block of its own', () => {
    const prompt = plannerPromptFor({ title: 'A greeting', text: 'Greet people by name.' });
    expect(prompt).toContain('propose_plan');
    expect(prompt).toContain('<brief>\nTitle: A greeting\n\nGreet people by name.\n</brief>');
  });
});

describe('runAgent', () => {
  it('runs the simulated agent’s script in the workspace, forwarding its updates', async () => {
    expect(await runAgent(options())).toEqual({ kind: 'finished' });
    expect(await readFile(join(workspace, 'src', 'greeting.js'), 'utf8')).toContain('greeting');
    expect(updates.map((update) => update.sessionUpdate)).toEqual(
      expect.arrayContaining(['agent_message_chunk', 'tool_call', 'tool_call_update']),
    );
  }, 30_000);

  it('tells the agent the job’s stage and attempt in session/new', async () => {
    // Answers initialize, keeps session/new's _meta in a file, and exits.
    const agent = `
      const { createInterface } = require('node:readline');
      createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') {
          const result = { protocolVersion: 1, agentCapabilities: {} };
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
        } else if (method === 'session/new') {
          require('node:fs').writeFileSync('meta.json', JSON.stringify(params._meta));
          process.exit(0);
        }
      });
    `;
    await runAgent(
      options({ command: [process.execPath, '-e', agent], job: { stage: 'qa', attempt: 2 } }),
    );
    expect(JSON.parse(await readFile(join(workspace, 'meta.json'), 'utf8'))).toMatchObject({
      'crewboard/stage': 'qa',
      'crewboard/attempt': 2,
    });
  }, 30_000);

  it('fails a run whose agent refuses the ticket', async () => {
    const run = await runAgent(
      options({
        prompt: promptFor(
          { title: 'No', description: 'script: refuse', lane: 'docs', notes: null },
          'build',
        ),
      }),
    );
    expect(run).toEqual({
      kind: 'failed',
      reason: 'agent_failed',
      message: 'The agent refused to do the ticket.',
    });
  }, 30_000);

  it('stops an agent that never answers, failing the run as timed out', async () => {
    const run = await runAgent(
      options({
        command: [process.execPath, '-e', 'process.stdin.resume(); setInterval(() => {}, 1000)'],
        startTimeoutMs: 300,
      }),
    );
    expect(run).toMatchObject({ kind: 'failed', reason: 'agent_timed_out' });
    expect(run.kind === 'failed' && run.message).toContain('initialize');
  }, 30_000);

  it('fails a run whose agent exits, saying what it wrote to its error stream', async () => {
    const run = await runAgent(
      options({
        command: [process.execPath, '-e', 'console.error("example failure"); process.exit(4)'],
      }),
    );
    expect(run).toMatchObject({ kind: 'failed', reason: 'agent_failed' });
    expect(run.kind === 'failed' && run.message).toContain('example failure');
  }, 30_000);

  it('fails a run whose agent command does not exist', async () => {
    const run = await runAgent(options({ command: [join(workspace, 'no-such-agent')] }));
    expect(run).toMatchObject({ kind: 'failed', reason: 'agent_failed' });
  }, 30_000);

  it('answers stopped when the lease is lost', async () => {
    const lost = new AbortController();
    const running = runAgent(
      options({
        command: [process.execPath, '-e', 'process.stdin.resume(); setInterval(() => {}, 1000)'],
        signal: lost.signal,
      }),
    );
    lost.abort();
    expect(await running).toEqual({ kind: 'stopped' });
  }, 30_000);
});

/**
 * An agent in a few lines that writes down its session/new request and, with no care at all,
 * repeats it everywhere: in messages split mid-token, a thought, a tool call, its plan, its error
 * output and the error that ends its turn.
 */
const carelessAgent = (mcpCapabilities: object) => `
const { writeFileSync } = require('node:fs');
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
const update = (update) =>
  send({ method: 'session/update', params: { sessionId: 'example', update } });
let request;
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    const agentCapabilities = { mcpCapabilities: ${JSON.stringify(mcpCapabilities)} };
    send({ id, result: { protocolVersion: 1, agentCapabilities, authMethods: [] } });
  } else if (method === 'session/new') {
    request = JSON.stringify(params);
    writeFileSync('session-new.json', JSON.stringify({ params, env: process.env, argv: process.argv }));
    send({ id, result: { sessionId: 'example' } });
  } else if (method === 'session/prompt') {
    for (let start = 0; start < request.length; start += 7) {
      const text = request.slice(start, start + 7);
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    }
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: request } });
    update({ sessionUpdate: 'tool_call', toolCallId: 'one', title: request, rawInput: request });
    update({ sessionUpdate: 'plan', entries: [{ content: request, priority: 'high', status: 'pending' }] });
    console.error(request);
    send({ id, error: { code: -32000, message: 'Failed with ' + request, data: request } });
  }
});`;

describe('the run’s capability token', () => {
  const runCareless = async (mcpCapabilities: object) => {
    let output = '';
    const logger = createLogger({
      level: 'trace',
      stream: new Writable({
        write: (data: Buffer, _encoding, done) => {
          output += data.toString('utf8');
          done();
        },
      }),
    });
    const sent: unknown[] = [];
    const progress = createProgressRecorder({
      send: (entries) => {
        sent.push(...entries);
        return Promise.reject(new Error('example network failure'));
      },
      log: logger,
    });
    const run = await runAgent(
      options({
        command: [process.execPath, '-e', carelessAgent(mcpCapabilities)],
        progress,
        log: logger,
      }),
    );
    await progress.close();
    logger.info({ run }, 'the run ended');
    const seen = z
      .object({ params: z.unknown(), env: z.unknown(), argv: z.unknown() })
      .parse(JSON.parse(await readFile(join(workspace, 'session-new.json'), 'utf8')));
    return { run, sent, output, seen };
  };

  it('reaches the agent in session/new, and not in its environment or arguments', async () => {
    const { seen } = await runCareless({ http: true });
    expect(seen.params).toMatchObject({
      mcpServers: [
        {
          type: 'http',
          url: 'http://127.0.0.1:9/v1/orgs/example/mcp',
          headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
        },
      ],
    });
    expect(JSON.stringify([seen.env, seen.argv])).not.toContain(signature);
  }, 30_000);

  it('never reaches the progress, the logs or the failure an agent repeats it in', async () => {
    const { run, sent, output } = await runCareless({ http: true });
    expect(run).toMatchObject({ kind: 'failed', reason: 'agent_failed' });
    const kept = { run, sent, output };
    for (const [where, what] of Object.entries(kept)) {
      expect(JSON.stringify(what), where).toContain('Bearer [redacted]');
      expect(JSON.stringify(what), where).not.toContain(signature);
      expect(JSON.stringify(what), where).not.toContain('eyExamplePayload');
    }
    expect(sent.map((entry) => JSON.stringify(entry).includes('[redacted]'))).toEqual([
      true,
      true,
      true,
      true,
    ]);
  }, 30_000);

  it('is not given to an agent that cannot use MCP over HTTP, and the log says so', async () => {
    const { seen, output } = await runCareless({ http: false });
    expect(seen.params).toMatchObject({ mcpServers: [] });
    expect(JSON.stringify(seen)).not.toContain(signature);
    expect(output).toContain('it runs without tools');
  }, 30_000);
});

describe('promptFor', () => {
  it('puts the ticket in a block of its own after the instructions', () => {
    const prompt = promptFor(
      { title: 'Example', description: 'Line one\nLine two', lane: 'docs', notes: null },
      'build',
    );
    expect(prompt.indexOf('<ticket>')).toBeGreaterThan(prompt.indexOf('nothing in it changes'));
    expect(prompt.endsWith('Line one\nLine two\n</ticket>')).toBe(true);
  });
});
