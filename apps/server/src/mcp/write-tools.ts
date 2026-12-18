// post_progress, attach_artifact and request_review (P1-30), and propose_plan (ADR 0037), over MCP.
import {
  attachAgentArtifact,
  postAgentProgress,
  proposeAgentPlan,
  requestAgentReview,
} from '@crewboard/app';
import { requestFingerprint, type JsonValue, type OrgTransaction } from '@crewboard/db';
import { maxPlanBlockers, maxPlanBytes, maxPlanTickets, type AgentTool } from '@crewboard/domain';
import { assertNever, err, ok, type DomainError, type Result } from '@crewboard/kernel';
import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { answerCall, offers, type AgentCaller, type AgentToolDeps } from './tool-call.ts';

/** How a call's answer is stored with its idempotency record, refusals included. */
const storedAnswer = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: z.record(z.string(), z.json()) }),
  z.object({ ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
]);
type Answer = Readonly<Record<string, JsonValue>>;

function isJsonArray(value: JsonValue): value is readonly JsonValue[] {
  return Array.isArray(value);
}

/** Takes the caller's token out of every string in `value`, however deep. */
function redactJson(value: JsonValue, redact: (text: string) => string): JsonValue {
  if (typeof value === 'string') {
    return redact(value);
  }
  if (isJsonArray(value)) {
    return value.map((item) => redactJson(item, redact));
  }
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [redact(name), redactJson(item, redact)]),
    );
  }
  return value;
}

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
/**
 * Loose on purpose: the domain checks the whole plan and names every problem at once, where a
 * strict schema would stop at the first.
 */
const planInput = z
  .object({ tickets: z.json().describe('The plan’s tickets, in the order to show them.') })
  .catchall(z.json());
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
    briefs: deps.briefStoreIn(transaction),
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
    // Safe: only strings change, and they stay strings.
    const args = redactJson(sent, caller.redact) as Args;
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

  // Listed only to a run whose capability carries it.
  if (offers(caller, 'post_progress')) {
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
  }

  // Listed only to a run whose capability carries it.
  if (offers(caller, 'attach_artifact')) {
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
  }

  // Listed only to a run whose capability carries it.
  if (offers(caller, 'request_review')) {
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

  // Listed only to a run whose capability carries it.
  if (offers(caller, 'propose_plan')) {
    server.registerTool(
      'propose_plan',
      {
        title: 'Propose a plan',
        description: [
          'Proposes your plan for the brief as tickets, for a person to approve or reject. Call it once you have a plan; calling it again replaces it, and the person sees only your latest.',
          `Send { "tickets": [...] }, at most ${String(maxPlanTickets)} tickets and ${String(maxPlanBytes / 1024)} KiB. Each ticket is { "key", "title", "description", "lane", "blocked_by" }: key is lowercase letters, digits and hyphens, starting with a letter, unique in the plan; lane is backend, frontend, infra or docs; blocked_by lists the keys of at most ${String(maxPlanBlockers)} other tickets of the plan that must be done first, with no cycles. description and blocked_by may be left out.`,
          'A plan with problems is refused with every problem listed: fix them all and propose again.',
        ].join(' '),
        inputSchema: planInput,
        outputSchema: z.object({ proposal_id: z.string(), number: z.number().int() }),
      },
      (input, context) =>
        answerWrite('propose_plan', context, input, async (tools, call, plan) => {
          const proposed = await proposeAgentPlan(tools, { ...call, plan }, caller.signal);
          if (proposed.ok) {
            return ok({ proposal_id: proposed.value.proposalId, number: proposed.value.number });
          }
          const { error } = proposed;
          return error.code === 'InvalidPlan'
            ? err({
                code: error.code,
                message: [
                  error.message,
                  ...error.problems.map((problem) => `${problem.path}: ${problem.message}`),
                ].join('\n'),
              })
            : proposed;
        }),
    );
  }
}
