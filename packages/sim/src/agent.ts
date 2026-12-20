// A simulated coding agent that speaks the Agent Client Protocol through the official library
// (@agentclientprotocol/sdk), so the runner can be tested end to end without a model. Each prompt
// names a session script by a line `script: <id>`; the agent plays its steps as session updates
// and file writes through the client's file system methods, calls the tools of the MCP server the
// session names, then ends the turn with the script's
// end reason. A script may play other steps for a QA stage or a first attempt, which the session's
// `_meta` names (ADR 0040). Everything it sends is decided by the script, the seed, the stage and
// the attempt: the same ones give the same session, update for update.
import { isAbsolute, join } from 'node:path';
import {
  agent,
  PROTOCOL_VERSION,
  RequestError,
  type AgentApp,
  type AgentContext,
  type ClientCapabilities,
  type ContentBlock,
  type SessionUpdate,
  type StopReason,
} from '@agentclientprotocol/sdk';
import type { Random } from '@crewboard/kernel';
import { createSeededRandom } from '@crewboard/kernel/testing';
import {
  connectBoardTools,
  httpServerOf,
  traceMetaOf,
  type BoardTools,
  type HttpMcpServer,
} from './board-tools.ts';
import {
  stepsFor,
  type ScriptCatalogue,
  type ScriptStep,
  type SessionScript,
  type SessionStage,
} from './script.ts';

export interface SimAgentOptions {
  /** The scripts a prompt can name. */
  readonly scripts: ScriptCatalogue;
  /** An unsigned 32-bit integer. Decides how text is split into chunks and the tool call IDs. */
  readonly seed: number;
}

/** What the agent says about itself in its `initialize` response. */
export const simAgentInfo = { name: 'crewboard-sim', version: '0.1.0' } as const;

/** The line of a prompt that names its script: `script: <id>`. */
const scriptLine = /^script:[ \t]*(\S+)[ \t]*$/m;

/** The longest piece a message or thought is split into. */
const maxChunkCodePoints = 24;

interface Session {
  readonly cwd: string;
  /** Where the board's tools are, if the client offered them. Its headers hold a credential. */
  readonly server: HttpMcpServer | undefined;
  /** The trace context to send with every tool call. */
  readonly traceMeta: Readonly<Record<string, string>>;
  readonly stage: SessionStage;
  /** Aborts the prompt turn in progress, if there is one. */
  turn: AbortController | undefined;
}

/** The job's stage and attempt, from a session's `_meta`; either may be absent. */
function stageOf(meta: Readonly<Record<string, unknown>> | null | undefined): SessionStage {
  const stage = meta?.['crewboard/stage'];
  const attempt = meta?.['crewboard/attempt'];
  return {
    stage: typeof stage === 'string' ? stage : undefined,
    attempt: typeof attempt === 'number' ? attempt : undefined,
  };
}

/** The text of a prompt's text blocks, joined by line breaks. */
function promptText(prompt: readonly ContentBlock[]): string {
  return prompt.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

/** The script a prompt names, or an invalid-params error that lists the known IDs. */
function scriptOf(scripts: ScriptCatalogue, prompt: readonly ContentBlock[]): SessionScript {
  const known = [...scripts.keys()].sort().join(', ');
  const id = scriptLine.exec(promptText(prompt))?.[1];
  if (id === undefined) {
    throw RequestError.invalidParams(
      { known_scripts: known },
      `the prompt names no script; add a line "script: <id>". Known scripts: ${known}.`,
    );
  }
  const script = scripts.get(id);
  if (script === undefined) {
    throw RequestError.invalidParams(
      { script: id, known_scripts: known },
      `no script has the ID "${id}". Known scripts: ${known}.`,
    );
  }
  return script;
}

/** Splits `text` into pieces of 1 to `maxChunkCodePoints` code points, as `random` decides. */
export function chunksOf(text: string, random: Random): readonly string[] {
  const codePoints = Array.from(text);
  const chunks: string[] = [];
  let start = 0;
  while (start < codePoints.length) {
    const length = 1 + (random.nextUint32() % maxChunkCodePoints);
    chunks.push(codePoints.slice(start, start + length).join(''));
    start += length;
  }
  return chunks;
}

/** A tool call ID that the seed decides, unique within the turn by its counter. */
function toolCallId(random: Random, count: number): string {
  return `sim-tool-${String(count)}-${random.nextUint32().toString(16).padStart(8, '0')}`;
}

/** Creates the simulated agent. Connect it to a client stream, or to a ClientApp in tests. */
export function createSimAgent(options: SimAgentOptions): AgentApp {
  const sessions = new Map<string, Session>();
  let capabilities: ClientCapabilities = {};
  let sessionCount = 0;

  const sessionOf = (sessionId: string): Session => {
    const session = sessions.get(sessionId);
    if (session === undefined) {
      throw RequestError.invalidParams({ session_id: sessionId }, 'no session has this ID.');
    }
    return session;
  };

  async function play(
    client: AgentContext,
    sessionId: string,
    session: Session,
    script: SessionScript,
    steps: readonly ScriptStep[],
    signal: AbortSignal,
  ): Promise<StopReason> {
    // Fresh for every turn, so a script plays the same whatever came before it.
    const random = createSeededRandom(options.seed);
    let toolCalls = 0;
    let tools: BoardTools | undefined;
    const update = (sessionUpdate: SessionUpdate) =>
      client.notify('session/update', { sessionId, update: sessionUpdate });

    const step = async (next: ScriptStep): Promise<void> => {
      switch (next.kind) {
        case 'message':
        case 'thought':
          for (const text of chunksOf(next.text, random)) {
            await update({
              sessionUpdate:
                next.kind === 'message' ? 'agent_message_chunk' : 'agent_thought_chunk',
              content: { type: 'text', text },
            });
          }
          return;
        case 'write_file': {
          const path = join(session.cwd, next.path);
          toolCalls += 1;
          const id = toolCallId(random, toolCalls);
          await update({
            sessionUpdate: 'tool_call',
            toolCallId: id,
            title: `Write ${next.path}`,
            kind: 'edit',
            status: 'in_progress',
            locations: [{ path }],
          });
          try {
            await client.request('fs/write_text_file', { sessionId, path, content: next.content });
          } catch (error) {
            await update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed' });
            throw error;
          }
          await update({
            sessionUpdate: 'tool_call_update',
            toolCallId: id,
            status: 'completed',
            content: [{ type: 'diff', path, newText: next.content }],
          });
          return;
        }
        case 'call_tool': {
          toolCalls += 1;
          const id = toolCallId(random, toolCalls);
          await update({
            sessionUpdate: 'tool_call',
            toolCallId: id,
            title: `Call ${next.tool}`,
            kind: 'other',
            status: 'in_progress',
          });
          let answered = false;
          try {
            if (session.server === undefined) {
              throw new Error('The session names no MCP server.');
            }
            tools ??= await connectBoardTools(session.server, {
              ...simAgentInfo,
              meta: session.traceMeta,
              signal,
            });
            answered = await tools.call(next.tool, next.arguments, signal);
          } catch (error) {
            // A cancelled turn ends as cancelled below, whatever its call was doing.
            if (!signal.aborted) {
              throw error;
            }
          } finally {
            await update({
              sessionUpdate: 'tool_call_update',
              toolCallId: id,
              status: answered ? 'completed' : 'failed',
            });
          }
          return;
        }
      }
    };

    try {
      for (const next of steps) {
        if (signal.aborted) {
          return 'cancelled';
        }
        await step(next);
      }
      return signal.aborted ? 'cancelled' : script.end;
    } finally {
      await tools?.close();
    }
  }

  return agent({ name: simAgentInfo.name })
    .onRequest('initialize', ({ params }) => {
      capabilities = params.clientCapabilities ?? {};
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { loadSession: false, mcpCapabilities: { http: true } },
        agentInfo: simAgentInfo,
        authMethods: [],
      };
    })
    .onRequest('session/new', ({ params }) => {
      if (!isAbsolute(params.cwd)) {
        throw RequestError.invalidParams({ cwd: params.cwd }, 'cwd must be an absolute path.');
      }
      sessionCount += 1;
      const sessionId = `sim-session-${String(sessionCount)}`;
      sessions.set(sessionId, {
        cwd: params.cwd,
        server: httpServerOf(params.mcpServers),
        traceMeta: traceMetaOf(params._meta),
        stage: stageOf(params._meta),
        turn: undefined,
      });
      return { sessionId };
    })
    .onRequest('session/prompt', async ({ params, client, signal }) => {
      const session = sessionOf(params.sessionId);
      if (session.turn !== undefined) {
        throw RequestError.invalidRequest(
          { session_id: params.sessionId },
          'the session is already answering a prompt.',
        );
      }
      const script = scriptOf(options.scripts, params.prompt);
      const steps = stepsFor(script, session.stage);
      if (
        steps.some((step) => step.kind === 'write_file') &&
        capabilities.fs?.writeTextFile !== true
      ) {
        throw RequestError.invalidRequest(
          { script: script.id },
          `the script "${script.id}" writes files, but the client did not offer fs.writeTextFile in initialize.`,
        );
      }
      if (steps.some((step) => step.kind === 'call_tool') && session.server === undefined) {
        throw RequestError.invalidRequest(
          { script: script.id },
          `the script "${script.id}" calls tools, but session/new named no MCP server over HTTP.`,
        );
      }
      const turn = new AbortController();
      session.turn = turn;
      try {
        const stopReason = await play(
          client,
          params.sessionId,
          session,
          script,
          steps,
          AbortSignal.any([turn.signal, signal]),
        );
        return { stopReason };
      } finally {
        session.turn = undefined;
      }
    })
    .onNotification('session/cancel', ({ params }) => {
      sessions.get(params.sessionId)?.turn?.abort();
    });
}
