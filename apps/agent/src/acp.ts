// The reference agent as an ACP agent (ADR 0047). It takes its role from the session's
// `crewboard/stage`, works through its steps, and shows them as session updates. A run that fails
// answers its prompt with an error, whose message the runner reports to the server: so no message
// here names the model, its address or the workspace's path.
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  agent,
  PROTOCOL_VERSION,
  RequestError,
  type AgentApp,
  type AgentContext,
  type ClientCapabilities,
  type McpServer,
  type SessionUpdate,
  type ToolKind,
} from '@agentclientprotocol/sdk';
import type { Result } from '@crewboard/kernel';
import { createAsker, type Activity } from './ask.ts';
import { createBoard, httpServerOf, traceMetaOf, type Board } from './board.ts';
import type { RunFailure, RunLimits } from './limits.ts';
import { newMarkerId } from './marked.ts';
import type { ModelProvider } from './model/provider.ts';
import { runBuilder } from './roles/builder.ts';
import { openWorkspace, type AcpFiles } from './workspace.ts';

export const agentInfo = { name: 'crewboard-agent', version: '0.1.0' } as const;

/** How often a reply that is still arriving is shown, so that the runner sees a live agent. */
const beatMs = 30_000;
/** JSON-RPC's code for an error of the application's own. */
const runFailed = -32_000;

export interface ReferenceAgentOptions {
  readonly model: ModelProvider;
  readonly contextTokens: number;
  readonly limits: RunLimits;
}

interface Session {
  readonly cwd: string;
  readonly mcpServers: readonly McpServer[];
  readonly meta: Readonly<Record<string, unknown>>;
  /** Aborts the prompt turn in progress, if there is one. */
  turn: AbortController | undefined;
}

/** Shows what the run does as ACP tool calls. */
function createActivities(update: (update: SessionUpdate) => Promise<void>) {
  let count = 0;
  return async (title: string, kind: ToolKind, path?: string): Promise<Activity> => {
    count += 1;
    const toolCallId = `call-${String(count)}`;
    const locations = path === undefined ? {} : { locations: [{ path }] };
    await update({
      ...{ sessionUpdate: 'tool_call', toolCallId, title, kind, status: 'in_progress' },
      ...locations,
    });
    let last = Date.now();
    return {
      beat: () => {
        if (Date.now() - last >= beatMs) {
          last = Date.now();
          // It fails only when the client is gone, which ends the run by itself.
          void update({
            ...{ sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' },
          }).catch(() => undefined);
        }
      },
      end: (status) => update({ sessionUpdate: 'tool_call_update', toolCallId, status }),
    };
  };
}

export function createReferenceAgent(options: ReferenceAgentOptions): AgentApp {
  const sessions = new Map<string, Session>();
  let capabilities: ClientCapabilities = {};

  async function build(
    client: AgentContext,
    sessionId: string,
    session: Session,
    prompt: string,
    signal: AbortSignal,
  ): Promise<Result<void, RunFailure>> {
    const update = (sessionUpdate: SessionUpdate) =>
      client.notify('session/update', { sessionId, update: sessionUpdate });
    const begin = createActivities(update);

    /** Runs `work` as an activity that ends as the work does. */
    async function shown<T>(
      what: readonly [title: string, kind: ToolKind, path?: string],
      work: () => Promise<T>,
      isDone: (answer: T) => boolean = () => true,
    ): Promise<T> {
      signal.throwIfAborted();
      const activity = await begin(...what);
      let done = false;
      try {
        const answer = await work();
        done = isDone(answer);
        return answer;
      } finally {
        await activity.end(done ? 'completed' : 'failed');
      }
    }

    const nameOf = (path: string) => relative(session.cwd, path).split(sep).join('/');
    const files: AcpFiles = {
      read: (path) =>
        shown([`Read ${nameOf(path)}`, 'read', path], async () => {
          const { content } = await client.request('fs/read_text_file', { sessionId, path });
          return content;
        }),
      write: (path, content) =>
        shown([`Write ${nameOf(path)}`, 'edit', path], async () => {
          await client.request('fs/write_text_file', { sessionId, path, content });
        }),
    };

    const server = httpServerOf(session.mcpServers);
    const board: Board | undefined =
      server === undefined ? undefined : createBoard(server, agentInfo, traceMetaOf(session.meta));
    try {
      return await runBuilder({
        ...{ prompt, markerId: newMarkerId(), limits: options.limits },
        asker: createAsker({
          ...{ model: options.model, contextTokens: options.contextTokens },
          ...{ limits: options.limits, signal },
          begin: (title) => begin(title, 'think'),
        }),
        workspace: await openWorkspace(session.cwd, files, options.limits),
        say: (text) =>
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }),
        showPlan: (entries) =>
          update({
            sessionUpdate: 'plan',
            entries: entries.map((entry) => ({ ...entry, priority: 'medium' })),
          }),
        callTool: async (tool, args) => {
          try {
            await shown(
              [`Call ${tool}`, 'other'],
              async () => (await board?.call(tool, args, signal)) ?? false,
              (answered) => answered,
            );
          } catch {
            // These tools only tell people about the work, so the work goes on without them.
            signal.throwIfAborted();
          }
        },
      });
    } finally {
      await board?.close().catch(() => undefined);
    }
  }

  return agent({ name: agentInfo.name })
    .onRequest('initialize', ({ params }) => {
      capabilities = params.clientCapabilities ?? {};
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { loadSession: false, mcpCapabilities: { http: true } },
        ...{ agentInfo, authMethods: [] },
      };
    })
    .onRequest('session/new', ({ params }) => {
      if (!isAbsolute(params.cwd)) {
        throw RequestError.invalidParams(undefined, 'cwd must be an absolute path.');
      }
      const sessionId = `session-${String(sessions.size + 1)}`;
      sessions.set(sessionId, {
        // Without a slash at its end, so that a file's name is what follows it.
        cwd: join(params.cwd),
        mcpServers: params.mcpServers,
        meta: params._meta ?? {},
        turn: undefined,
      });
      return { sessionId };
    })
    .onRequest('session/prompt', async ({ params, client, signal }) => {
      const session = sessions.get(params.sessionId);
      if (session === undefined) {
        throw RequestError.sessionNotFound(params.sessionId);
      }
      if (session.turn !== undefined) {
        throw RequestError.invalidRequest(undefined, 'the session is already answering a prompt.');
      }
      if (session.meta['crewboard/stage'] !== 'build') {
        throw new RequestError(runFailed, 'This version of the reference agent only builds.');
      }
      if (capabilities.fs?.readTextFile !== true || capabilities.fs.writeTextFile !== true) {
        throw new RequestError(runFailed, 'The reference agent needs a client that offers files.');
      }
      const prompt = params.prompt
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('\n');
      const turn = new AbortController();
      session.turn = turn;
      const cancelled = AbortSignal.any([turn.signal, signal]);
      try {
        const run = await build(client, params.sessionId, session, prompt, cancelled);
        if (cancelled.aborted) {
          return { stopReason: 'cancelled' };
        }
        if (!run.ok) {
          throw new RequestError(runFailed, run.error.message);
        }
        return { stopReason: 'end_turn' };
      } catch (error) {
        if (cancelled.aborted) {
          return { stopReason: 'cancelled' };
        }
        if (error instanceof RequestError && error.code === runFailed) {
          throw error;
        }
        // Not its message: it may hold an address or a path.
        const kind = error instanceof Error ? error.name : 'unknown';
        throw new RequestError(runFailed, `The reference agent failed unexpectedly (${kind}).`);
      } finally {
        session.turn = undefined;
      }
    })
    .onNotification('session/cancel', ({ params }) => {
      sessions.get(params.sessionId)?.turn?.abort();
    });
}
