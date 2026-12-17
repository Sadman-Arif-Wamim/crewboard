// Plays one prompt of the simulated agent to its end through an in-memory ACP client, for tests
// that care what the agent does rather than how it is started.
import {
  client,
  PROTOCOL_VERSION,
  type McpServer,
  type SessionUpdate,
  type StopReason,
} from '@agentclientprotocol/sdk';
import { createSimAgent } from './agent.ts';
import { builtInScripts } from './built-in-scripts.ts';
import type { ScriptCatalogue } from './script.ts';

export interface PlayOptions {
  /** The prompt, with its `script: <id>` line. */
  readonly prompt: string;
  /** An absolute path. Nothing is written there: writes are answered and kept. */
  readonly cwd: string;
  readonly mcpServers: McpServer[];
  /** The session's `_meta`, such as a trace context. */
  readonly meta?: Record<string, unknown>;
  /** The built-in scripts unless given. */
  readonly scripts?: ScriptCatalogue;
  /** Cancels the turn once settled. */
  readonly cancelWhen?: Promise<void>;
}

export interface PlayedSession {
  readonly stopReason: StopReason;
  readonly updates: readonly SessionUpdate[];
  readonly writes: readonly { readonly path: string; readonly content: string }[];
}

export async function playSession(options: PlayOptions): Promise<PlayedSession> {
  const updates: SessionUpdate[] = [];
  const writes: { path: string; content: string }[] = [];
  const app = client()
    .onNotification('session/update', ({ params }) => {
      updates.push(params.update);
    })
    .onRequest('fs/write_text_file', ({ params }) => {
      writes.push({ path: params.path, content: params.content });
      return {};
    });
  const agent = createSimAgent({ scripts: options.scripts ?? builtInScripts(), seed: 7 });
  const stopReason = await app.connectWith(agent, async (context) => {
    await context.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { writeTextFile: true } },
    });
    const { sessionId } = await context.request('session/new', {
      cwd: options.cwd,
      mcpServers: options.mcpServers,
      ...(options.meta === undefined ? {} : { _meta: options.meta }),
    });
    const turn = context.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: options.prompt }],
    });
    if (options.cancelWhen !== undefined) {
      await options.cancelWhen;
      await context.notify('session/cancel', { sessionId });
    }
    return (await turn).stopReason;
  });
  return { stopReason, updates, writes };
}
