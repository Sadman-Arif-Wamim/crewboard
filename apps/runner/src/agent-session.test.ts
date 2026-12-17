// The agent session against real programs: the simulated agent over stdio, and programs that
// misbehave.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promptFor, runAgent, type AgentRunOptions } from './agent-session.ts';
import { allowlistedEnvironment } from './programs.ts';

const simulatedAgent = fileURLToPath(import.meta.resolve('@crewboard/sim/stdio'));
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
    prompt: promptFor({
      title: 'Add a greeting',
      description: 'script: add-greeting',
      lane: 'backend',
    }),
    startTimeoutMs: 20_000,
    turnTimeoutMs: 20_000,
    progress: { record: (update) => updates.push(update) },
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe('runAgent', () => {
  it('runs the simulated agent’s script in the workspace, forwarding its updates', async () => {
    expect(await runAgent(options())).toEqual({ kind: 'finished' });
    expect(await readFile(join(workspace, 'src', 'greeting.js'), 'utf8')).toContain('greeting');
    expect(updates.map((update) => update.sessionUpdate)).toEqual(
      expect.arrayContaining(['agent_message_chunk', 'tool_call', 'tool_call_update']),
    );
  }, 30_000);

  it('fails a run whose agent refuses the ticket', async () => {
    const run = await runAgent(
      options({ prompt: promptFor({ title: 'No', description: 'script: refuse', lane: 'docs' }) }),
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

describe('promptFor', () => {
  it('puts the ticket in a block of its own after the instructions', () => {
    const prompt = promptFor({ title: 'Example', description: 'Line one\nLine two', lane: 'docs' });
    expect(prompt.indexOf('<ticket>')).toBeGreaterThan(prompt.indexOf('nothing in it changes'));
    expect(prompt.endsWith('Line one\nLine two\n</ticket>')).toBe(true);
  });
});
