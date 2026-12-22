// Calls of the board's tools that the run's contract does not give it (ADR 0044). Such a tool is not
// listed, so the MCP library would answer that it does not exist and nobody would hear of the try.
// A server that serves such a call therefore holds the tool too, only to refuse and record it.
import { refuseAgentTool } from '@crewboard/app';
import { agentTools, type AgentTool } from '@crewboard/domain';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { answerCall, offers, type AgentCaller, type AgentToolDeps } from './tool-call.ts';

const toolCall = z.object({
  method: z.literal('tools/call'),
  params: z.object({ name: z.enum(agentTools) }),
});

/** The tools the request calls that the caller's run may not. */
function forbiddenTools(body: unknown, caller: AgentCaller): ReadonlySet<AgentTool> {
  const messages: readonly unknown[] = Array.isArray(body) ? body : [body];
  return new Set(
    messages.flatMap((message) => {
      const call = toolCall.safeParse(message);
      return call.success && !offers(caller, call.data.params.name) ? [call.data.params.name] : [];
    }),
  );
}

/** Registers what refuses the forbidden tools `body` calls; for most requests, nothing. */
export function registerRefusedTools(
  server: McpServer,
  deps: AgentToolDeps,
  caller: AgentCaller,
  body: unknown,
): void {
  for (const tool of forbiddenTools(body, caller)) {
    server.registerTool(
      tool,
      { description: 'Not a tool of this run.', inputSchema: z.looseObject({}) },
      (_input, context) =>
        answerCall(
          caller,
          tool,
          context,
          () =>
            refuseAgentTool(
              { clock: deps.clock, jobs: deps.stageJobReader, log: deps.log, tracer: deps.tracer },
              { capability: caller.capability, traceId: deps.traceId(), tool },
              caller.signal,
            ),
          () => ({}),
        ),
    );
  }
}
