// post_progress, attach_artifact and request_review (P1-30), over MCP.
import { attachAgentArtifact, postAgentProgress, requestAgentReview } from '@crewboard/app';
import { requestFingerprint, type JsonValue, type OrgTransaction } from '@crewboard/db';
import type { AgentTool } from '@crewboard/domain';
import { assertNever, err, ok, type DomainError, type Result } from '@crewboard/kernel';
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { answerCall, type AgentCaller, type AgentToolDeps } from './tool-call.ts';

/** How a call's answer is stored with its idempotency record, refusals included. */
const storedAnswer = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: z.record(z.string(), z.string()) }),
  z.object({ ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
]);
type Answer = Readonly<Record<string, string>>;

/**
 * Runs a write once per call. MCP has no Idempotency-Key, so the key is a hash of the job, the
 * lease's fencing token, the tool, the JSON-RPC request ID and the arguments: a client that sends
 * the same request again gets the first answer, and another request is another write (ADR 0031).
 */
async function runOnce(
  deps: AgentToolDeps,
  caller: AgentCaller,
  call: {
    readonly tool: AgentTool;
    readonly requestId: string | number;
    readonly args: Answer;
  },
  write: (transaction: OrgTransaction) => Promise<Result<Answer, DomainError<string>>>,
): Promise<Result<Answer, DomainError<string>>> {
  const { capability } = caller;
  const fingerprint = requestFingerprint({
    method: 'POST',
    path: call.tool,
    body: {
      job_id: capability.jobId,
      fencing_token: capability.fencingToken,
      request_id: call.requestId,
      arguments: call.args,
    },
  });
  if (!fingerprint.ok) {
    return err({
      code: 'InvalidText',
      message: 'The arguments hold characters that cannot be stored, such as NUL.',
    });
  }
  const outcome = await deps.idempotentWrites.run(
    {
      scope: { orgId: capability.orgId, principal: { kind: 'agent', runId: capability.runId } },
      key: `mcp-${Buffer.from(fingerprint.value).toString('hex')}`,
      fingerprint: fingerprint.value,
    },
    async (transaction) => {
      const result = await write(transaction);
      const body: JsonValue = result.ok
        ? { ok: true, value: { ...result.value } }
        : { ok: false, error: { code: result.error.code, message: result.error.message } };
      return { status: 200, headers: {}, body };
    },
    { signal: caller.signal },
  );
  switch (outcome.kind) {
    case 'completed':
    case 'replayed': {
      const stored = storedAnswer.parse(outcome.response.body);
      return stored.ok ? ok(stored.value) : err(stored.error);
    }
    case 'in-flight':
      return err({
        code: 'CallInFlight',
        message: 'This same call is still running. Wait for it.',
      });
    case 'key-reused':
      throw new Error('Two different tool calls hashed to the same idempotency key.');
    default:
      return assertNever(outcome);
  }
}

const progressInput = z.strictObject({
  text: z.string().describe('What you did or found, in a sentence or two. At most 8 KiB.'),
});
const artifactInput = z.strictObject({
  name: z.string().describe('A short name, such as "Test report".'),
  text: z.string().describe('The whole document, as text.'),
});
const reviewInput = z.strictObject({
  summary: z.string().describe('What you changed and what to look at. At most 8 KiB.'),
});

export function registerWriteTools(
  server: McpServer,
  deps: AgentToolDeps,
  caller: AgentCaller,
): void {
  const writeDeps = (transaction: OrgTransaction) => ({
    clock: deps.clock,
    ids: deps.ids,
    tracer: deps.tracer,
    store: deps.stageJobStoreIn(transaction),
    log: deps.logIn(transaction),
    progress: deps.progressStoreIn(transaction),
    artifacts: deps.artifactStoreIn(transaction),
    reviews: deps.reviewStoreIn(transaction),
    maxArtifactBytes: deps.maxArtifactBytes,
  });

  /** Redacts the arguments, then runs `write` on them once, inside the call's trace. */
  const answerWrite = <Args extends Answer>(
    tool: AgentTool,
    context: ServerContext,
    sent: Args,
    write: (
      transaction: ReturnType<typeof writeDeps>,
      call: { readonly capability: AgentCaller['capability']; readonly traceId: string },
      args: Args,
    ) => Promise<Result<Answer, DomainError<string>>>,
  ) => {
    // Safe: only the values change, and they stay strings.
    const args = Object.fromEntries(
      Object.entries(sent).map(([name, value]) => [name, caller.redact(value)]),
    ) as Args;
    return answerCall(
      caller,
      tool,
      context,
      () => {
        const call = { capability: caller.capability, traceId: deps.traceId() };
        return runOnce(deps, caller, { tool, requestId: context.mcpReq.id, args }, (transaction) =>
          write(writeDeps(transaction), call, args),
        );
      },
      (answer) => answer,
    );
  };

  server.registerTool(
    'post_progress',
    {
      title: 'Post progress',
      description: 'Adds a short message to your run’s progress, for the people following it.',
      inputSchema: progressInput,
      outputSchema: z.object({ status: z.literal('posted') }),
    },
    (input, context) =>
      answerWrite('post_progress', context, input, async (tools, call, { text }) => {
        const posted = await postAgentProgress(tools, { ...call, text }, caller.signal);
        return posted.ok ? ok({ status: 'posted' }) : posted;
      }),
  );

  server.registerTool(
    'attach_artifact',
    {
      title: 'Attach a document',
      description: `Attaches a text document to your run, such as a test report or your notes. At most ${String(deps.maxArtifactBytes)} bytes.`,
      inputSchema: artifactInput,
      outputSchema: z.object({ artifact_id: z.string() }),
    },
    (input, context) =>
      answerWrite('attach_artifact', context, input, async (tools, call, { name, text }) => {
        const attached = await attachAgentArtifact(tools, { ...call, name, text }, caller.signal);
        return attached.ok ? ok({ artifact_id: attached.value.artifactId }) : attached;
      }),
  );

  server.registerTool(
    'request_review',
    {
      title: 'Request a review',
      description:
        'Says your work is ready to be looked at. Call it once, when you are done: it records your summary and moves nothing on the board.',
      inputSchema: reviewInput,
      outputSchema: z.object({ status: z.literal('requested') }),
    },
    (input, context) =>
      answerWrite('request_review', context, input, async (tools, call, { summary }) => {
        const requested = await requestAgentReview(tools, { ...call, summary }, caller.signal);
        return requested.ok ? ok({ status: 'requested' }) : requested;
      }),
  );
}
