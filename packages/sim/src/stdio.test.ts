// The simulated agent as a program, driven over stdio by the official library's client, as a
// runner drives any agent it starts.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { client, ndJsonStream, PROTOCOL_VERSION, type StopReason } from '@agentclientprotocol/sdk';
import { describe, expect, it } from 'vitest';

const entry = fileURLToPath(new URL('./stdio.ts', import.meta.url));

function start(args: readonly string[]) {
  const child = spawn(process.execPath, [entry, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const exited = new Promise<number | null>((resolve) => {
    child.on('exit', (code) => {
      resolve(code);
    });
  });
  return { child, exited, stderr: () => stderr };
}

describe('the simulated agent over stdio', () => {
  it('plays a script for a client on its stdin and stdout, then exits when stdin closes', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'crewboard-sim-stdio-'));
    const agent = start(['--seed', '7']);
    try {
      const writes: string[] = [];
      const app = client().onRequest('fs/write_text_file', ({ params }) => {
        writes.push(params.path);
        return {};
      });
      const stream = ndJsonStream(
        Writable.toWeb(agent.child.stdin),
        // A pipe without an encoding yields bytes; Node types its web stream as any chunk.
        Readable.toWeb(agent.child.stdout) as ReadableStream<Uint8Array>,
      );
      const stopReason = await app.connectWith(stream, async (context): Promise<StopReason> => {
        await context.request('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: true } },
        });
        const session = await context.buildSession(cwd).start();
        const { stopReason: reason } = await session.prompt('script: add-greeting');
        return reason;
      });

      expect(stopReason).toBe('end_turn');
      expect(writes).toEqual([join(cwd, 'src/greeting.js')]);
      agent.child.stdin.end();
      expect(await agent.exited).toBe(0);
    } finally {
      agent.child.kill();
      await rm(cwd, { recursive: true, force: true });
    }
  }, 30_000);

  it('refuses a seed that is not an unsigned 32-bit integer', async () => {
    const agent = start(['--seed', '-1']);
    expect(await agent.exited).toBe(2);
    expect(agent.stderr()).toContain('--seed must be a whole number');
  }, 30_000);
});
