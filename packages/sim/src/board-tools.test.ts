// The simulated agent's tool calls, against a small MCP server over HTTP that answers by hand: no
// server library, so the test shows what the agent really sends.
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { McpServer } from '@agentclientprotocol/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { parseScriptCatalogue } from './script.ts';
import { playSession } from './testing.ts';

const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
const bearer = 'Bearer example-capability-token';

const messageSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string(),
  params: z
    .object({
      name: z.string().optional(),
      arguments: z.unknown().optional(),
      _meta: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) {
    close();
  }
});

/** An MCP server of an older revision whose tool `refused` fails and `hangs` never answers. */
async function aToolServer() {
  const calls: { message: z.infer<typeof messageSchema>; headers: IncomingHttpHeaders }[] = [];
  let onCall: () => void = () => undefined;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      const message = messageSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      const answer = (body: object) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...body }));
      };
      if (message.id === undefined) {
        response.writeHead(202).end();
      } else if (message.method === 'initialize') {
        answer({
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'example', version: '1.0.0' },
          },
        });
      } else if (message.method === 'tools/call') {
        calls.push({ message, headers: request.headers });
        onCall();
        if (message.params?.name !== 'hangs') {
          const isError = message.params?.name === 'refused';
          answer({ result: { content: [{ type: 'text', text: 'example answer' }], isError } });
        }
      } else {
        answer({ error: { code: -32601, message: 'Method not found' } });
      }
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
  return {
    calls,
    called: new Promise<void>((resolve) => {
      onCall = resolve;
    }),
    server: {
      type: 'http',
      name: 'crewboard',
      url: `http://127.0.0.1:${String(port)}/mcp`,
      headers: [{ name: 'Authorization', value: bearer }],
    } satisfies McpServer,
  };
}

/** Plays steps in a session that names `servers`; `cancelWhen` cancels the turn once settled. */
function play(steps: readonly unknown[], servers: McpServer[], cancelWhen?: Promise<void>) {
  const scripts = parseScriptCatalogue([{ id: 'example', steps, end: 'end_turn' }]);
  if (!scripts.ok) {
    throw new Error(scripts.error.message);
  }
  return playSession({
    prompt: 'script: example',
    cwd: join('/', 'workspace', 'example'),
    mcpServers: servers,
    meta: { traceparent, other: 'not sent on' },
    scripts: scripts.value,
    ...(cancelWhen === undefined ? {} : { cancelWhen }),
  });
}

const callOf = (tool: string) => ({ kind: 'call_tool', tool, arguments: { text: 'Example.' } });

describe('the simulated agent’s tool calls', () => {
  it('reach the session’s MCP server with its headers and trace context', async () => {
    const tools = await aToolServer();
    const { stopReason, updates } = await play([callOf('post_progress')], [tools.server]);
    expect(stopReason).toBe('end_turn');
    expect(tools.calls).toHaveLength(1);
    expect(tools.calls[0]).toMatchObject({
      message: {
        params: { name: 'post_progress', arguments: { text: 'Example.' }, _meta: { traceparent } },
      },
      headers: { authorization: bearer },
    });
    expect(tools.calls[0]?.message.params?._meta).not.toHaveProperty('other');
    expect(updates).toMatchObject([
      { sessionUpdate: 'tool_call', title: 'Call post_progress', status: 'in_progress' },
      { sessionUpdate: 'tool_call_update', status: 'completed' },
    ]);
    expect(JSON.stringify(updates)).not.toContain('example-capability-token');
  });

  it('go on after one the server refuses, shown as failed', async () => {
    const tools = await aToolServer();
    const { stopReason, updates } = await play(
      [callOf('refused'), callOf('post_progress')],
      [tools.server],
    );
    expect(stopReason).toBe('end_turn');
    expect(
      updates.flatMap((update) =>
        update.sessionUpdate === 'tool_call_update' ? [update.status] : [],
      ),
    ).toEqual(['failed', 'completed']);
  });

  it('stop when the turn is cancelled', async () => {
    const tools = await aToolServer();
    const { stopReason } = await play([callOf('hangs')], [tools.server], tools.called);
    expect(stopReason).toBe('cancelled');
  });

  it('need a server: a script that calls tools is refused in a session without one', async () => {
    await expect(play([callOf('post_progress')], [])).rejects.toThrow('named no MCP server');
  });
});
