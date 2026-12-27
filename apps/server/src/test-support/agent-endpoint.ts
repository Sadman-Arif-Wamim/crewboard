// The MCP endpoint over in-memory stores, with the official client calling it through `inject()`.
import { generateKeyPairSync } from 'node:crypto';
import { Writable } from 'node:stream';
import {
  mintRunCapability,
  type AgentArtifactStore,
  type AgentReviewStore,
  type DependencyReader,
  type ProgressStore,
  type ProjectSummaryReader,
  type StageJobReader,
  type StageJobStore,
  type TicketReader,
  type ToolCallLog,
  type Tracer,
} from '@crewboard/app';
import type { RecordedResponse } from '@crewboard/db';
import {
  parseCapabilityLifetime,
  type ArtifactAttached,
  type LeasedStageJob,
  type ReviewRequested,
  type ToolCallDecided,
} from '@crewboard/domain';
import type { Clock, IdGenerator, OrgId, Random, Result, StageJobId } from '@crewboard/kernel';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { LightMyRequestResponse } from 'fastify';
import { createCapabilityTokens } from '../auth/capability-tokens.ts';
import {
  unavailableAuthDeps,
  unavailableFeedDeps,
  unavailableProjectDeps,
  unavailableRunnerDeps,
  unavailableStageJobDeps,
  unavailableTicketDeps,
} from '../auth/unavailable.ts';
import { createRateLimiter } from '../http/rate-limit.ts';
import { buildServer } from '../server.ts';
import { inMemoryIdempotentWrites } from './writes.ts';
import { agentCallLimit } from '../mcp/route.ts';

/** Made anew on every run: no key is ever committed, not even a fake one. */
const capabilityKey = generateKeyPairSync('ed25519').privateKey;
export const exampleTraceId = '0af7651916cd43dd8448eb211c80319c';
export const agentTokenLifetimeMs = 600_000;

function parsed<T>(result: Result<T, unknown>): T {
  if (!result.ok) {
    throw new Error('Expected a valid test value.');
  }
  return result.value;
}

/**
 * What the endpoint runs on: the in-memory doubles of `@crewboard/app/testing`, made by the test
 * itself, since only test files may import them.
 */
export interface AgentEndpointParts {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly random: Random;
  readonly tracer: Tracer;
  /** From `anAgentRun`. */
  readonly run: {
    readonly job: LeasedStageJob;
    readonly jobs: {
      readonly reader: StageJobReader;
      storeFor(orgId: OrgId): StageJobStore;
      progressFor(orgId: OrgId): ProgressStore;
      progressOf(jobId: StageJobId): readonly unknown[];
    };
    readonly tools: {
      readonly log: ToolCallLog;
      readonly artifacts: AgentArtifactStore;
      readonly reviews: AgentReviewStore;
      readonly storedArtifacts: readonly unknown[];
      readonly storedReviews: readonly unknown[];
      readonly events: readonly {
        readonly event: ToolCallDecided | ArtifactAttached | ReviewRequested;
        readonly traceId: string;
      }[];
    };
    readonly tickets: TicketReader;
    readonly dependencies: DependencyReader;
    readonly summaries: ProjectSummaryReader;
  };
  /** Replaces the run's own log of reads. */
  readonly log?: ToolCallLog;
  readonly traceId?: () => string;
}

/**
 * A server whose MCP endpoint serves a run that holds its job, with in-memory stores behind it.
 * `close` ends its clients too.
 */
export async function anAgentEndpoint(parts: AgentEndpointParts) {
  const { clock, ids, random, tracer, run } = parts;
  const closers: (() => Promise<unknown>)[] = [];
  const tokens = createCapabilityTokens({ privateKey: capabilityKey, clock });
  let logs = '';
  const writes = inMemoryIdempotentWrites();
  const storedResponses: RecordedResponse[] = [];
  const server = await buildServer(
    {
      logLevel: 'trace',
      requestTimeoutMs: 10_000,
      logStream: new Writable({
        write: (chunk: Buffer, _encoding, done) => {
          logs += chunk.toString('utf8');
          done();
        },
      }),
    },
    {
      checkDatabase: () => Promise.resolve(),
      auth: {
        ...unavailableAuthDeps(),
        clock,
        ids,
        random,
        tracer,
        traceId: parts.traceId ?? (() => exampleTraceId),
        idempotentWrites: {
          run: (request, work, options) =>
            writes.run(
              request,
              async (transaction) => {
                const response = await work(transaction);
                storedResponses.push(response);
                return response;
              },
              options,
            ),
        },
      },
      feed: unavailableFeedDeps(),
      projects: unavailableProjectDeps(),
      runners: unavailableRunnerDeps(),
      stageJobs: {
        ...unavailableStageJobDeps(),
        jobTraceparentIn: () => Promise.resolve(null),
        stageJobStoreIn: (transaction) => run.jobs.storeFor(transaction.orgId),
        stageJobReader: run.jobs.reader,
        progressStoreIn: (transaction) => run.jobs.progressFor(transaction.orgId),
        capabilityTokens: tokens,
        agentTools: {
          log: parts.log ?? run.tools.log,
          dependencyReader: run.dependencies,
          summaryReader: run.summaries,
          logIn: () => run.tools.log,
          artifactStoreIn: () => run.tools.artifacts,
          reviewStoreIn: () => run.tools.reviews,
          maxArtifactBytes: 2_000,
        },
        agentCallLimiter: createRateLimiter({ clock, ...agentCallLimit }),
      },
      tickets: { ...unavailableTicketDeps(), ticketReader: run.tickets },
    },
  );
  closers.push(() => server.close());

  /** The token the server hands the runner that holds the job. */
  const tokenFor = async (job: LeasedStageJob) =>
    parsed(
      await mintRunCapability(
        {
          clock,
          reader: run.jobs.reader,
          tokens,
          tracer,
          lifetimeMs: parsed(parseCapabilityLifetime(agentTokenLifetimeMs)),
        },
        {
          orgId: job.orgId,
          jobId: job.id,
          claim: { holder: job.lease.holder, fencingToken: job.lease.fencingToken },
        },
        AbortSignal.timeout(5_000),
      ),
    ).token;
  const token = await tokenFor(run.job);
  const path = `/v1/orgs/${run.job.orgId}/mcp`;

  /** `fetch` for the MCP client, answered by the server without a socket. */
  const injected = async (url: string | URL, init: RequestInit = {}): Promise<Response> => {
    const response = await server.inject({
      method: init.method === 'GET' ? 'GET' : init.method === 'DELETE' ? 'DELETE' : 'POST',
      url: new URL(url).pathname,
      headers: Object.fromEntries(new Headers(init.headers)),
      ...(typeof init.body === 'string' ? { payload: init.body } : {}),
    });
    return new Response(response.statusCode === 202 ? null : response.body, {
      status: response.statusCode,
      headers: { 'content-type': response.headers['content-type'] ?? 'text/plain' },
    });
  };
  const connect = async (
    bearer = token,
    mode: 'legacy' | { pin: string } = { pin: '2026-07-28' },
  ) => {
    const client = new Client(
      { name: 'example-agent', version: '1.0.0' },
      { versionNegotiation: { mode } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://crewboard.test${path}`), {
        requestInit: { headers: { authorization: `Bearer ${bearer}` } },
        fetch: injected,
      }),
    );
    closers.push(() => client.close());
    return client;
  };
  /** A tools/call of an older client, as raw JSON-RPC, so a test can choose its ID and repeat it. */
  const post = (
    payload: unknown,
    options: {
      readonly authorization?: string | undefined;
      readonly path?: string;
      readonly headers?: Record<string, string>;
    } = {},
  ): Promise<LightMyRequestResponse> =>
    server.inject({
      method: 'POST',
      url: options.path ?? path,
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        ...('authorization' in options
          ? options.authorization === undefined
            ? {}
            : { authorization: options.authorization }
          : { authorization: `Bearer ${token}` }),
        ...options.headers,
      },
      payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
    });
  const stored = () => ({
    progress: run.jobs.progressOf(run.job.id),
    artifacts: run.tools.storedArtifacts,
    reviews: run.tools.storedReviews,
  });
  const decisions = () =>
    run.tools.events.flatMap(({ event }) =>
      event.type === 'ToolCallDecided' ? [[event.payload.tool, event.payload.reason]] : [],
    );
  return {
    server,
    token,
    tokenFor,
    path,
    connect,
    post,
    stored,
    decisions,
    storedResponses,
    logs: () => logs,
    close: () =>
      Promise.all(
        closers
          .splice(0)
          .reverse()
          .map((close) => close()),
      ),
  };
}

/** A tools/call message as an older client writes it. */
export const rawCall = (name: string, args: object, id: number | string = 1) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});

/** The text of a tool's error, which it must be marked as. */
export function errorOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  if (result.isError !== true) {
    throw new Error('Expected the tool to refuse or fail.');
  }
  const [content] = result.content;
  return content?.type === 'text' ? content.text : '';
}
