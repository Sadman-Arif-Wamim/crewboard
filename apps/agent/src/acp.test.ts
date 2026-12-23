// Whole sessions of the agent over ACP, with a real folder, a model that answers from a list, and a
// small MCP server that answers by hand.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  client,
  PROTOCOL_VERSION,
  type McpServer,
  type SessionUpdate,
} from '@agentclientprotocol/sdk';
import { ok } from '@crewboard/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createReferenceAgent } from './acp.ts';
import { defaultLimits } from './limits.ts';
import type { ModelProvider } from './model/provider.ts';

const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
const summary = 'Adds a farewell.';
const replies = [
  { files: ['a.js'] },
  { summary, steps: [{ path: 'b.js', change: 'Say goodbye.' }] },
  { content: 'export const b = 1;\n' },
];

let root: string;
const closers: (() => void)[] = [];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'crewboard-agent-acp-'));
  await writeFile(join(root, 'a.js'), 'export const a = 1;\n');
});
afterEach(async () => {
  for (const close of closers.splice(0)) {
    close();
  }
  await rm(root, { recursive: true, force: true });
});

const messageSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});

/** A board that lists `tools` and answers every call well. */
async function aBoard(tools: readonly string[]) {
  const calls: unknown[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => (body += chunk.toString()));
    request.on('end', () => {
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      const { id, method, params } = messageSchema.parse(JSON.parse(body));
      const results: Record<string, unknown> = {
        initialize: {
          ...{ protocolVersion: '2025-11-25', capabilities: { tools: {} } },
          serverInfo: { name: 'example', version: '1.0.0' },
        },
        'tools/list': {
          tools: tools.map((name) => ({ name, inputSchema: { type: 'object' } })),
        },
        'tools/call': { content: [{ type: 'text', text: 'Done.' }] },
      };
      if (method === 'tools/call') {
        calls.push({ ...params, authorization: request.headers.authorization });
      }
      if (id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const result = results[method];
      const answer =
        result === undefined ? { error: { code: -32601, message: 'Unknown.' } } : { result };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id, ...answer }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  // Safe: a server listening on a TCP port has an AddressInfo.
  const { port } = server.address() as AddressInfo;
  const board: McpServer = {
    ...{ type: 'http', name: 'crewboard', url: `http://127.0.0.1:${String(port)}/mcp` },
    headers: [{ name: 'Authorization', value: 'Bearer example-capability-token' }],
  };
  return { board, calls };
}

function modelThatReplies(all: readonly unknown[]): ModelProvider {
  let next = 0;
  return {
    ask: () => {
      const text = JSON.stringify(all[next] ?? null);
      next += 1;
      return Promise.resolve(ok({ kind: 'whole', text }));
    },
  };
}

interface SessionOptions {
  readonly model?: ModelProvider;
  readonly mcpServers?: McpServer[];
  readonly stage?: string;
  readonly offersWrites?: boolean;
  readonly cancelWhen?: Promise<void>;
}

async function runSession(options: SessionOptions = {}) {
  const updates: SessionUpdate[] = [];
  const requested: string[] = [];
  const app = client()
    .onNotification('session/update', ({ params }) => {
      updates.push(params.update);
    })
    .onRequest('fs/read_text_file', async ({ params }) => {
      requested.push(`read ${params.path}`);
      return { content: await readFile(params.path, 'utf8') };
    })
    .onRequest('fs/write_text_file', async ({ params }) => {
      requested.push(`write ${params.path}`);
      await writeFile(params.path, params.content);
      return {};
    });
  const agent = createReferenceAgent({
    ...{ model: options.model ?? modelThatReplies(replies), contextTokens: 16_384 },
    limits: defaultLimits,
  });
  const ended = await app.connectWith(agent, async (context) => {
    await context.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: options.offersWrites ?? true },
      },
    });
    const { sessionId } = await context.request('session/new', {
      ...{ cwd: root, mcpServers: options.mcpServers ?? [] },
      _meta: { traceparent, 'crewboard/stage': options.stage ?? 'build', 'crewboard/attempt': 1 },
    });
    const turn = context
      .request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Do it.' }] })
      .then(
        ({ stopReason }) => stopReason as string,
        (error: unknown) => (error instanceof Error ? error.message : 'unknown'),
      );
    if (options.cancelWhen !== undefined) {
      await options.cancelWhen;
      await context.notify('session/cancel', { sessionId });
    }
    return turn;
  });
  return { ended, updates, requested };
}

/** Each tool call's title and how it ended. */
function toolCalls(updates: readonly SessionUpdate[]) {
  return updates.flatMap((update) => {
    if (update.sessionUpdate !== 'tool_call') {
      return [];
    }
    const end = updates.findLast(
      (later) =>
        later.sessionUpdate === 'tool_call_update' && later.toolCallId === update.toolCallId,
    );
    return [[update.title, end?.sessionUpdate === 'tool_call_update' ? end.status : undefined]];
  });
}

describe('a session of the reference agent', () => {
  it('builds with files over ACP and the board’s tools, and shows each step', async () => {
    const { board, calls } = await aBoard(['post_progress', 'request_review', 'ask_human']);
    const { ended, updates, requested } = await runSession({ mcpServers: [board] });
    expect(ended).toBe('end_turn');
    expect(await readFile(join(root, 'b.js'), 'utf8')).toBe('export const b = 1;\n');
    expect(requested).toEqual([`read ${join(root, 'a.js')}`, `write ${join(root, 'b.js')}`]);
    expect(toolCalls(updates)).toEqual([
      ['Choose the files to read', 'completed'],
      ['Read a.js', 'completed'],
      ['Plan the change', 'completed'],
      ['Write file 1 of 1', 'completed'],
      ['Write b.js', 'completed'],
      ['Call post_progress', 'completed'],
      ['Call request_review', 'completed'],
    ]);
    const from = {
      ...{ authorization: 'Bearer example-capability-token', _meta: { traceparent } },
    };
    expect(calls).toMatchObject([
      { name: 'post_progress', arguments: { text: 'Step 1 of 1, b.js: Say goodbye.' }, ...from },
      { name: 'request_review', arguments: { summary }, ...from },
    ]);
    expect(updates.filter(({ sessionUpdate }) => sessionUpdate === 'plan')).toHaveLength(2);
  });

  it('calls no tool that the board does not list, and does the work without it', async () => {
    const { board, calls } = await aBoard(['request_review']);
    const { ended, updates } = await runSession({ mcpServers: [board] });
    expect(ended).toBe('end_turn');
    expect(calls).toMatchObject([{ name: 'request_review' }]);
    expect(toolCalls(updates)).toContainEqual(['Call post_progress', 'failed']);
  });

  it('does the work without a board it cannot reach', async () => {
    const { board } = await aBoard([]);
    closers.splice(0).forEach((close) => {
      close();
    });
    const { ended, updates } = await runSession({ mcpServers: [board] });
    expect(ended).toBe('end_turn');
    expect(toolCalls(updates)).toContainEqual(['Call request_review', 'failed']);
  });

  it.each(['plan', 'qa'])('refuses a %s job, which it cannot do yet', async (stage) => {
    const { ended, updates } = await runSession({ stage });
    expect(ended).toBe('This version of the reference agent only builds.');
    expect(updates).toEqual([]);
  });

  it('refuses a client that does not take written files', async () => {
    const { ended } = await runSession({ offersWrites: false });
    expect(ended).toBe('The reference agent needs a client that offers files.');
  });

  it('fails with the reason a run gives', async () => {
    const { ended, requested } = await runSession({ model: modelThatReplies([]) });
    expect(ended).toMatch(/^The model gave no usable reply to "Choose the files to read" in 3/);
    expect(requested).toEqual([]);
  });

  it('says only the kind of an error it did not expect, whose words could hold anything', async () => {
    const model: ModelProvider = {
      ask: () => Promise.reject(new TypeError('Bad address http://example-model.internal')),
    };
    const { ended } = await runSession({ model });
    expect(ended).toBe('The reference agent failed unexpectedly (TypeError).');
  });

  it('stops asking the model when it is cancelled, and says so', async () => {
    let asked: () => void = () => undefined;
    const cancelWhen = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const model: ModelProvider = {
      ask: (_request, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new Error('Aborted.'));
          });
          asked();
        }),
    };
    const { ended, updates } = await runSession({ model, cancelWhen });
    expect(ended).toBe('cancelled');
    expect(toolCalls(updates)).toEqual([['Choose the files to read', 'failed']]);
  });
});
