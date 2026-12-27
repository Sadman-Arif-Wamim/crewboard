// What the board's tools share (P1-29, P1-30): who calls, how a call joins its run's trace, and
// how a use case's result is told to the agent.
import type {
  AgentArtifactStore,
  AgentReviewStore,
  BriefStore,
  DependencyReader,
  ProgressStore,
  ProjectSummaryReader,
  StageJobReader,
  StageJobStore,
  TicketReader,
  ToolCallLog,
  Tracer,
} from '@crewboard/app';
import type { IdempotentWrites, OrgTransaction } from '@crewboard/db';
import type { AgentTool, RunCapability } from '@crewboard/domain';
import type { Clock, DomainError, IdGenerator, Random, Result } from '@crewboard/kernel';
import { createUseCaseTracer, inRemoteTrace } from '@crewboard/telemetry';
import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';

/** What agents' tool calls need from the composition root, beside what other routes use. */
export interface AgentToolConfig {
  /** Records the decision on a call that only reads, in a transaction of its own. */
  readonly log: ToolCallLog;
  readonly dependencyReader: DependencyReader;
  readonly summaryReader: ProjectSummaryReader;
  readonly logIn: (transaction: OrgTransaction) => ToolCallLog;
  readonly artifactStoreIn: (transaction: OrgTransaction) => AgentArtifactStore;
  readonly reviewStoreIn: (transaction: OrgTransaction) => AgentReviewStore;
  /** From CREWBOARD_ARTIFACT_MAX_BYTES. */
  readonly maxArtifactBytes: number;
}

export interface AgentToolDeps extends AgentToolConfig {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly random: Random;
  readonly tracer: Tracer;
  /** The trace ID to record on events, read inside the call's trace. */
  readonly traceId: () => string;
  readonly stageJobReader: StageJobReader;
  readonly ticketReader: TicketReader;
  readonly idempotentWrites: IdempotentWrites;
  readonly stageJobStoreIn: (transaction: OrgTransaction) => StageJobStore;
  readonly progressStoreIn: (transaction: OrgTransaction) => ProgressStore;
  /** A planner's brief, for its proposals (ADR 0037). */
  readonly briefStoreIn: (transaction: OrgTransaction) => BriefStore;
}

/** The agent behind one request. Its token is not here: nothing past authentication needs it. */
export interface AgentCaller {
  readonly capability: RunCapability;
  readonly signal: AbortSignal;
  /** Takes the caller's own token out of text it sent, so it is never stored or logged. */
  readonly redact: (text: string) => string;
  readonly log: { error(details: object, message: string): void };
}

/** Whether the caller's run may call `tool`: only those tools are listed to it. */
export function offers(caller: AgentCaller, tool: string): boolean {
  return (caller.capability.tools as readonly string[]).includes(tool);
}

/** An error the agent can act on: the code says what happened, the message what it means. */
export function toolError(error: DomainError<string>): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: `${error.code}: ${error.message}` }],
  };
}

/** A tool's answer, as structured content and as the same JSON in text for older clients. */
function toolAnswer(value: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
}

const toolTracer = createUseCaseTracer('@crewboard/server');

/**
 * Runs one call inside the trace its `_meta` names, and answers its result. An exception is logged
 * here and told to the agent as a plain failure: left to the SDK, its message would reach the agent.
 */
export function answerCall<T>(
  caller: AgentCaller,
  tool: AgentTool,
  context: ServerContext,
  call: () => Promise<Result<T, DomainError<string>>>,
  toJson: (value: T) => Record<string, unknown>,
): Promise<CallToolResult> {
  const { runId, subject } = caller.capability;
  return inRemoteTrace(context.mcpReq._meta ?? {}, () =>
    toolTracer.inActiveSpan('mcp.tool', async (span) => {
      // The tool's name is one of crewboard's own; nothing the agent wrote goes on the span.
      span.setAttribute('crewboard.tool', tool);
      span.setAttribute('crewboard.run.id', runId);
      span.setAttribute(
        subject.kind === 'ticket' ? 'crewboard.ticket.id' : 'crewboard.brief.id',
        subject.kind === 'ticket' ? subject.ticketId : subject.briefId,
      );
      try {
        const result = await call();
        return result.ok ? toolAnswer(toJson(result.value)) : toolError(result.error);
      } catch (error) {
        span.recordException(error);
        caller.log.error({ err: error, tool, run_id: runId }, 'a tool call failed');
        return toolError({
          code: 'ToolCallFailed',
          message: 'crewboard could not run the tool. Nothing was changed; try again.',
        });
      }
    }),
  );
}
