// Answers what an agent asks the runner for over ACP (ADR 0044): to read or write a file, for
// permission, or for a terminal. Each is decided by the role's contract and the workspace's edges.
// Every request is counted; every permission decision and every refusal also goes to the run's
// progress and the runner's log. A file read or written as allowed is only counted, since the agent
// reports its own tool calls.
import {
  client,
  RequestError,
  type RequestPermissionRequest,
  type SessionUpdate,
} from '@agentclientprotocol/sdk';
import type { PermissionRefusalReason, PermissionTotals } from '@crewboard/domain';
import type { RolePermissions } from '@crewboard/role-contracts';
import {
  decidePermission,
  type PermissionOutcome,
  type ToolCallKind,
} from './permission-policy.ts';
import { cleanOutput } from './programs.ts';
import type { PermissionEntry } from './progress.ts';
import { PathRefused, type WorkspaceFiles } from './workspace-files.ts';

/** How many of an agent's tool calls are remembered; past that, the oldest is forgotten. */
const maxRememberedCalls = 1_000;

export interface AgentRequestDeps {
  readonly files: WorkspaceFiles;
  readonly permissions: RolePermissions;
  /** Takes the run's token and the engine's secrets out of what the agent wrote. */
  readonly redact: (text: string) => string;
  readonly update: (update: SessionUpdate) => void;
  readonly decided: (entry: PermissionEntry) => void;
  readonly log: { info(details: Record<string, unknown>, message: string): void };
  /** Called with the agent's steps so far, each time there is one more (ADR 0049). */
  readonly onSteps: (total: number) => void;
  /** Whether the run is ending: ACP asks that a cancelled turn's requests are answered so. */
  readonly isEnding: () => boolean;
}

interface KnownCall {
  readonly kinds: readonly ToolCallKind[];
  readonly paths: readonly string[];
}

/** What a session update or a permission request says of a tool call. */
interface SaidOfCall {
  readonly toolCallId: string;
  readonly kind?: ToolCallKind | null;
  readonly locations?: readonly { readonly path: string }[] | null;
}

/** The ACP client that answers the agent, and how many requests it allowed and refused so far. */
export function agentRequests(deps: AgentRequestDeps) {
  const { files, permissions } = deps;
  let allowed = 0;
  let refused = 0;
  const calls = new Map<string, KnownCall>();
  /** Every tool call the agent named. No longer than the step limit, which ends the run. */
  const callIds = new Set<string>();
  let requested = 0;

  /** An agent that reports no tool calls still takes a step with each thing it asks for. */
  function countSteps(change: () => void): void {
    const before = Math.max(callIds.size, requested);
    change();
    const after = Math.max(callIds.size, requested);
    if (after > before) {
      deps.onSteps(after);
    }
  }
  const countRequest = () => {
    countSteps(() => {
      requested += 1;
    });
  };

  /** Adds to what the agent has said of the call, so it cannot take back that it is a command. */
  function said(call: SaidOfCall): KnownCall {
    if (!deps.isEnding()) {
      countSteps(() => callIds.add(call.toolCallId));
    }
    const known = calls.get(call.toolCallId);
    const now: KnownCall = {
      kinds: [...new Set([...(known?.kinds ?? []), ...(call.kind ? [call.kind] : [])])],
      paths: [
        ...new Set([
          ...(known?.paths ?? []),
          ...(call.locations ?? []).map((location) => location.path),
        ]),
      ],
    };
    calls.set(call.toolCallId, now);
    if (calls.size > maxRememberedCalls) {
      const [oldest] = calls.keys();
      calls.delete(oldest ?? '');
    }
    return now;
  }

  function record(
    title: string,
    tool: ToolCallKind,
    reason: PermissionRefusalReason | null,
    path?: string,
  ): void {
    const decision = reason === null ? 'allowed' : 'refused';
    const clean = deps.redact(cleanOutput(title));
    deps.decided({ kind: 'permission', title: clean, tool, decision, reason });
    deps.log.info(
      {
        ...{ title: clean, tool, decision, reason },
        ...(path === undefined ? {} : { path: deps.redact(path) }),
      },
      'decided what the agent asked for',
    );
  }

  function refuse(
    title: string,
    tool: ToolCallKind,
    reason: PermissionRefusalReason,
    path?: string,
  ): void {
    refused += 1;
    record(title, tool, reason, path);
  }

  /** Runs a file operation, counting it; a refused path is the JSON-RPC error the agent gets. */
  async function onFile<T>(
    what: { readonly title: string; readonly tool: 'read' | 'edit'; readonly path: string },
    operation: () => Promise<T>,
  ): Promise<T> {
    countRequest();
    try {
      const answer = await operation();
      allowed += 1;
      return answer;
    } catch (error) {
      if (!(error instanceof PathRefused)) {
        allowed += 1;
        throw error;
      }
      if (error.refusal === null) {
        allowed += 1;
      } else {
        refuse(what.title, what.tool, error.refusal, what.path);
      }
      throw RequestError.invalidParams({ path: what.path }, error.message);
    }
  }

  async function permission(params: RequestPermissionRequest): Promise<PermissionOutcome> {
    if (deps.isEnding()) {
      return { outcome: 'cancelled' };
    }
    countRequest();
    const { toolCall, options } = params;
    const { kinds, paths } = said(toolCall);
    const { refusal, outcome } = await decidePermission(
      files,
      { kinds, paths, options },
      permissions,
    );
    if (refusal === null) {
      allowed += 1;
    } else {
      refused += 1;
    }
    record(toolCall.title ?? '', toolCall.kind ?? kinds.at(-1) ?? 'other', refusal);
    return outcome;
  }

  const app = client()
    .onRequest('fs/read_text_file', ({ params }) =>
      onFile({ title: 'Read a file', tool: 'read', path: params.path }, async () => ({
        content: await files.readText(params.path, { line: params.line, limit: params.limit }),
      })),
    )
    .onRequest('fs/write_text_file', ({ params }) =>
      onFile({ title: 'Write a file', tool: 'edit', path: params.path }, async () => {
        if (!permissions.changeFiles) {
          throw new PathRefused('Your role may not change files.', 'file_changes_not_allowed');
        }
        await files.writeText(params.path, params.content);
        return {};
      }),
    )
    // Never offered in initialize, since the runner runs the tests itself. An agent that asks
    // anyway is told so, and that it asked is recorded.
    .onRequest('terminal/create', () => {
      countRequest();
      refuse('Open a terminal', 'execute', 'commands_not_allowed');
      throw RequestError.methodNotFound('terminal/create');
    })
    .onRequest('session/request_permission', async ({ params }) => ({
      outcome: await permission(params),
    }))
    .onNotification('session/update', ({ params }) => {
      const { update } = params;
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        said(update);
      }
      deps.update(update);
    });

  return { app, totals: (): PermissionTotals => ({ allowed, refused }) };
}
