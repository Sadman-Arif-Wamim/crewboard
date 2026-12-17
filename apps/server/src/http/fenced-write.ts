// Runner requests on a stage job they hold (ADR 0008, ADR 0027, ADR 0028). Every one sends the
// lease's fencing token. Writes are registered with `fencedRunnerRoute`, which hands the handler
// the job and the lease the runner claims to hold; the use case checks that claim through the
// app's shared guard, `withFencedJob`, in the transaction of the write, so a stale token gets 409
// StaleLease and changes nothing. Reads are registered with `fencedRunnerRead`, whose handler
// checks the same claim before it answers anything. `registerFencedWriteGuard` refuses, at
// startup, any route under a job's path registered another way.
import { unknownJob, type FencedWrite } from '@crewboard/app';
import { parseFencingToken, type RunnerUnauthenticated } from '@crewboard/domain';
import { StageJobId, type Result } from '@crewboard/kernel';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { domainProblem, problemResponse, sendProblem, sendResult } from './problems.ts';
import type { RequestContext } from './request-context.ts';
import {
  isWriteMethod,
  resultResponse,
  writeRoute,
  type RunnerCaller,
  type WriteDeps,
  type WriteInput,
  type WriteResponse,
  type WriteRouteOptions,
} from './idempotency.ts';
import { isFencedHandler, registerFencedHandler } from './write-registry.ts';

/** Every route under a stage job's path, `/v1/orgs/:org_id/stage-jobs/:job_id/...`. */
const jobPath = /\/stage-jobs\/:job_id(\/|$)/;

export const stageJobParams = z.object({ org_id: z.string(), job_id: z.string() });

/** The fencing token a runner's write on a job sends: the one its claim was granted. */
export const fencingTokenField = z
  .number()
  .int()
  .min(0)
  .describe('The fencing token of the lease, as the claim answered it. A stale one gets 409.');

/** The header a runner's read on a job sends its fencing token in; a read has no body. */
export const fencingTokenHeader = 'crewboard-fencing-token';

/**
 * Makes the server refuse, at startup, any route under a stage job's path that was not
 * registered with `fencedRunnerRoute` or `fencedRunnerRead`. Call it before adding routes.
 */
export function registerFencedWriteGuard(app: FastifyInstance): void {
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (jobPath.test(route.url) && !isFencedHandler(route.handler)) {
      const how = methods.some(isWriteMethod) ? 'fencedRunnerRoute' : 'fencedRunnerRead';
      throw new Error(
        `${methods.join(',')} ${route.url} reaches a stage job without ${how}; every request on a job must check the fencing token (ADR 0008).`,
      );
    }
  });
}

const fencedReadHeaders = z.object({
  [fencingTokenHeader]: z.coerce.number().pipe(fencingTokenField),
});

export interface FencedReadOptions {
  readonly url: string;
  readonly summary: string;
  readonly description: string;
  readonly tags: readonly string[];
  /** OpenAPI responses, beside the 401, 404 and 409 every fenced read can answer. */
  readonly response: Readonly<Record<number, unknown>>;
  readonly handler: (input: {
    readonly request: FastifyRequest;
    readonly reply: FastifyReply;
    readonly context: RequestContext;
    readonly read: FencedWrite;
  }) => Promise<FastifyReply>;
}

/**
 * Registers a runner's read on a stage job it holds, at a path under `/stage-jobs/:job_id/`. The
 * runner sends its token in the Crewboard-Fencing-Token header; the handler gets the job and the
 * lease it presents, and must check them before answering. A job ID that does not parse is
 * answered as an unknown job, without running it.
 */
export function fencedRunnerRead(
  app: FastifyInstance,
  deps: {
    readonly contextOf: (
      request: FastifyRequest,
    ) => Promise<Result<RequestContext, RunnerUnauthenticated>>;
  },
  options: FencedReadOptions,
): void {
  if (!jobPath.test(options.url)) {
    throw new Error(`${options.url} is not under a stage job's path, /stage-jobs/:job_id/.`);
  }
  const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> => {
    const context = await deps.contextOf(request);
    if (!context.ok) {
      return sendProblem(reply, domainProblem(request, context.error));
    }
    const { principal } = context.value;
    // Fastify has validated both against the route's schemas; this only gives them their types.
    const params = stageJobParams.parse(request.params);
    const token = parseFencingToken(fencedReadHeaders.parse(request.headers)[fencingTokenHeader]);
    if (principal.kind !== 'runner' || !token.ok) {
      throw new Error('A fenced read ran without a runner, or with a token its schema refuses.');
    }
    const jobId = StageJobId.parse(params.job_id);
    if (!jobId.ok) {
      return sendResult(request, reply, unknownJob());
    }
    return options.handler({
      request,
      reply,
      context: context.value,
      read: {
        jobId: jobId.value,
        claim: { holder: principal.runnerId, fencingToken: token.value },
      },
    });
  };
  registerFencedHandler(handler);
  // Registered without the Zod type provider, whose reply types come from the response schemas:
  // the handler is made before the route, so it can be recorded as fenced before onRoute runs.
  // The server's Zod compilers still validate the params and the header.
  app.get(
    options.url,
    {
      // A HEAD route would reach the job without a handler registered as fenced.
      exposeHeadRoute: false,
      schema: {
        summary: options.summary,
        description: options.description,
        tags: [...options.tags],
        params: stageJobParams,
        headers: fencedReadHeaders,
        response: {
          ...options.response,
          401: problemResponse('No valid runner credential for this organization'),
          404: problemResponse('The organization has no such stage job'),
          409: problemResponse(
            'StaleLease: another runner holds the job now. LeaseExpired: the lease ran out. Stop work on the job either way.',
          ),
        },
      },
    },
    handler,
  );
}

export interface FencedRouteOptions<
  BodySchema extends z.ZodObject<{ fencing_token: z.ZodNumber }>,
> extends Omit<
  WriteRouteOptions<BodySchema, typeof stageJobParams>,
  'handler' | 'caller' | 'organization' | 'params' | 'registerHandler' | 'body'
> {
  readonly body: BodySchema;
  readonly handler: (
    input: WriteInput<z.output<BodySchema>, z.output<typeof stageJobParams>> & {
      readonly write: FencedWrite;
    },
  ) => Promise<WriteResponse>;
}

/**
 * Registers a runner's write on a stage job it holds, at a path under `/stage-jobs/:job_id/`. The
 * handler gets the job and the lease the runner presents; a job ID that does not parse is
 * answered as an unknown job, without running it.
 */
export function fencedRunnerRoute<BodySchema extends z.ZodObject<{ fencing_token: z.ZodNumber }>>(
  app: FastifyInstance,
  deps: WriteDeps & { readonly caller: RunnerCaller },
  options: FencedRouteOptions<BodySchema>,
): void {
  if (!jobPath.test(options.url)) {
    throw new Error(`${options.url} is not under a stage job's path, /stage-jobs/:job_id/.`);
  }
  writeRoute(app, deps, {
    ...options,
    caller: deps.caller,
    params: stageJobParams,
    registerHandler: registerFencedHandler,
    handler: async (input) => {
      const principal = input.context.principal;
      const token = parseFencingToken(input.body.fencing_token);
      if (principal.kind !== 'runner' || !token.ok) {
        throw new Error('A fenced route ran without a runner, or with a token its schema refuses.');
      }
      const jobId = StageJobId.parse(input.params.job_id);
      if (!jobId.ok) {
        return resultResponse(input.request, unknownJob(), { status: 200 });
      }
      return options.handler({
        ...input,
        write: {
          jobId: jobId.value,
          claim: { holder: principal.runnerId, fencingToken: token.value },
        },
      });
    },
  });
}
