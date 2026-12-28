// The reference agent as an ACP agent (ADRs 0047 and 0048). It takes its role from the session's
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
import { assertNever, type Result } from '@crewboard/kernel';
import { z } from 'zod';
import { briefRules, createAsker, ticketRules, type Activity } from './ask.ts';
import { createBoard, httpServerOf, traceMetaOf, type Board, type ToolAnswer } from './board.ts';
import { limitsWithin, plannerRunMs, type RunFailure, type RunLimits } from './limits.ts';
import { newMarkerId } from './marked.ts';
import { withTokenCount, type ModelProvider, type ReplyTokens } from './model/provider.ts';
import { runBuilder } from './roles/builder.ts';
import { runPlanner, type Proposed } from './roles/planner.ts';
import { runQa } from './roles/qa.ts';
import type { TicketDeps } from './roles/role.ts';
import { summaryFolders, summaryTool } from './summary.ts';
import { openWorkspace, type AcpFiles } from './workspace.ts';

export const agentInfo = { name: 'crewboard-agent', version: '0.3.0' } as const;

/** How often a reply that is still arriving is shown, so that the runner sees a live agent. */
const beatMs = 30_000;
/** JSON-RPC's code for an error of the application's own. */
const runFailed = -32_000;

/** What a runner may start the agent for, as `crewboard/stage` names it (ADR 0040). */
const stageSchema = z.enum(['plan', 'build', 'qa']);
type Stage = z.infer<typeof stageSchema>;
/** Which files the work changed that a QA run checks (ADR 0048). */
const changedSchema = z.object({ names: z.array(z.string()), total: z.number() });

/** What the runner allows the run (ADR 0049); an older runner does not say. */
const runnerLimitsSchema = z.object({
  time_ms: z.number().positive(),
  steps: z.number().positive(),
  output_bytes: z.number().positive(),
});

/**
 * What the turn's questions took, where Claude's adapter puts it too: ACP has no stable field for it
 * yet. Nothing when the model's server does not count.
 */
function tokenMeta(spent: ReplyTokens | undefined) {
  return spent === undefined
    ? {}
    : {
        _meta: {
          quota: {
            token_count: {
              totalTokens: spent.input + spent.output,
              inputTokens: spent.input,
              outputTokens: spent.output,
            },
          },
        },
      };
}

/** What the board made of a plan. Only its words about the plan itself go back to the model. */
export function proposedOf(answer: ToolAnswer | undefined): Proposed {
  switch (answer?.kind) {
    case 'done':
      return { kind: 'accepted' };
    case 'refused': {
      const [first = '', ...problems] = answer.text.split('\n');
      const code = /^[A-Za-z]{1,40}(?=:)/.exec(first)?.[0];
      return code === 'InvalidPlan'
        ? { kind: 'refused', problems: problems.length === 0 ? [first] : problems }
        : {
            kind: 'failed',
            message: `The board did not take the plan${code === undefined ? '' : ` (${code})`}.`,
          };
    }
    case 'missing':
    case undefined:
      return { kind: 'failed', message: 'The board does not let this run propose a plan.' };
    default:
      return assertNever(answer);
  }
}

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
function createActivities(update: (update: SessionUpdate) => Promise<void>, most: number) {
  let count = 0;
  return async (title: string, kind: ToolKind, path?: string): Promise<Activity> => {
    if (count >= most) {
      throw new RequestError(
        runFailed,
        `The run took ${String(count)} steps, the most it may, and was not done.`,
      );
    }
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

  async function work(
    client: AgentContext,
    sessionId: string,
    session: Session,
    stage: Stage,
    prompt: string,
    model: ModelProvider,
    signal: AbortSignal,
  ): Promise<Result<void, RunFailure>> {
    const { runMs } = options.limits;
    const limits = limitsWithin(
      stage === 'plan'
        ? { ...options.limits, runMs: Math.min(runMs, plannerRunMs) }
        : options.limits,
      runnerLimitsSchema.safeParse(session.meta['crewboard/limits']).data,
    );
    const update = (sessionUpdate: SessionUpdate) =>
      client.notify('session/update', { sessionId, update: sessionUpdate });
    const begin = createActivities(update, limits.calls);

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
    const callBoard = (tool: string, args: Readonly<Record<string, unknown>>) =>
      shown(
        [`Call ${tool}`, 'other'],
        async () => board?.call(tool, args, signal),
        (answer) => answer?.kind === 'done',
      );
    /** What `work` with the board comes to, or `otherwise` when the board could not be reached. */
    async function reached<T>(work: () => Promise<T>, otherwise: T): Promise<T> {
      try {
        return await work();
      } catch (error) {
        signal.throwIfAborted();
        // The run's own step limit, which ends it here as anywhere.
        if (error instanceof RequestError) {
          throw error;
        }
        return otherwise;
      }
    }
    try {
      const shared = {
        ...{ prompt, markerId: newMarkerId(), limits },
        asker: createAsker({
          ...{ model, contextTokens: options.contextTokens, limits, signal },
          rules: stage === 'plan' ? briefRules : ticketRules,
          begin: (title) => begin(title, 'think'),
        }),
        workspace: await openWorkspace(session.cwd, files, limits),
        summaryFolders: () =>
          reached(async () => {
            // Not even shown as a step to a run whose contract is older than the tool.
            if ((await board?.offers(summaryTool, signal)) !== true) {
              return undefined;
            }
            const answer = await callBoard(summaryTool, {});
            return answer?.kind === 'done' ? summaryFolders(answer.content) : undefined;
          }, undefined),
        say: (text: string) =>
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }),
      };
      if (stage === 'plan') {
        return await runPlanner({
          ...shared,
          propose: (plan) =>
            reached<Proposed>(async () => proposedOf(await callBoard('propose_plan', plan)), {
              ...{ kind: 'failed', message: 'The board could not be reached with the plan.' },
            }),
        });
      }
      const deps: TicketDeps = {
        ...shared,
        showPlan: (entries) =>
          update({
            sessionUpdate: 'plan',
            entries: entries.map((entry) => ({ ...entry, priority: 'medium' })),
          }),
        // These tools only tell people about the work, so the work goes on without them.
        callTool: (tool, args) =>
          reached(async () => {
            await callBoard(tool, args);
          }, undefined),
      };
      if (stage === 'build') {
        return await runBuilder(deps);
      }
      const changed = changedSchema.safeParse(session.meta['crewboard/changed_files']);
      return await runQa({ ...deps, changed: changed.data });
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
      const stage = stageSchema.safeParse(session.meta['crewboard/stage']);
      if (!stage.success) {
        throw new RequestError(runFailed, 'The reference agent was not told a stage it knows.');
      }
      // A planner may not change files, so its client does not offer to write them.
      const canWrite = stage.data === 'plan' || capabilities.fs?.writeTextFile === true;
      if (capabilities.fs?.readTextFile !== true || !canWrite) {
        throw new RequestError(runFailed, 'The reference agent needs a client that offers files.');
      }
      const prompt = params.prompt
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('\n');
      const turn = new AbortController();
      session.turn = turn;
      const cancelled = AbortSignal.any([turn.signal, signal]);
      const { model, spent } = withTokenCount(options.model);
      try {
        const run = await work(
          ...([client, params.sessionId, session, stage.data, prompt, model, cancelled] as const),
        );
        if (cancelled.aborted) {
          return { stopReason: 'cancelled', ...tokenMeta(spent()) };
        }
        if (!run.ok) {
          throw new RequestError(runFailed, run.error.message);
        }
        return { stopReason: 'end_turn', ...tokenMeta(spent()) };
      } catch (error) {
        if (cancelled.aborted) {
          return { stopReason: 'cancelled', ...tokenMeta(spent()) };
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
