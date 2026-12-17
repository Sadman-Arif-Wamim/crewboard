// Runner writes on a stage job they hold (ADR 0008, ADR 0027). Every one sends the lease's fencing
// token, and every one is registered with `fencedRunnerRoute`, which hands its handler the job and
// the lease the runner claims to hold. The use case checks that claim through the app's shared
// guard, `withFencedJob`, in the transaction of the write: a stale token gets 409 StaleLease and
// changes nothing. `registerFencedWriteGuard` refuses, at startup, any write under a job's path
// registered another way.
import { unknownJob, type FencedWrite } from '@crewboard/app';
import { parseFencingToken } from '@crewboard/domain';
import { StageJobId } from '@crewboard/kernel';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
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

/**
 * Makes the server refuse, at startup, any write route under a stage job's path that was not
 * registered with `fencedRunnerRoute`. Call it before adding routes.
 */
export function registerFencedWriteGuard(app: FastifyInstance): void {
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (methods.some(isWriteMethod) && jobPath.test(route.url) && !isFencedHandler(route.handler)) {
      throw new Error(
        `${methods.join(',')} ${route.url} writes to a stage job without fencedRunnerRoute; every such write must check the fencing token (ADR 0008).`,
      );
    }
  });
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
