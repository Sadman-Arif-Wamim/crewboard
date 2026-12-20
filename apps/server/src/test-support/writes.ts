// Write dependencies for unit tests, without Postgres. The integration tests use the real ones.
import {
  withOrgTransaction,
  type IdempotentWrites,
  type RecordedResponse,
  type TransactionPool,
} from '@crewboard/db';
import {
  assertNever,
  OrgId,
  UserId,
  ok,
  type IdGenerator,
  type Principal,
} from '@crewboard/kernel';
import type { WriteDeps } from '../http/idempotency.ts';
import type { RequestContext } from '../http/request-context.ts';

/** A pool whose connections accept every statement and return no rows. */
const pretendPool: TransactionPool = {
  connect: () =>
    Promise.resolve({
      query: () => Promise.resolve({ rows: [] }),
      release: () => undefined,
      on: () => undefined,
      off: () => undefined,
    }),
};

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

function principalKey(principal: Principal): string {
  switch (principal.kind) {
    case 'user':
      return `user/${principal.userId}`;
    case 'agent':
      return `agent/${principal.runId}`;
    case 'runner':
      return `runner/${principal.runnerId}`;
    default:
      return assertNever(principal);
  }
}

/**
 * `IdempotentWrites` in memory, with the outcomes of the Postgres one: a request still running
 * holds its key, and a repeat gets its stored response or `key-reused`.
 */
export function inMemoryIdempotentWrites(): IdempotentWrites {
  const records = new Map<
    string,
    { readonly fingerprint: Uint8Array; readonly response: RecordedResponse }
  >();
  const running = new Set<string>();
  return {
    run: async (request, work, options) => {
      const id = `${request.scope.orgId}/${principalKey(request.scope.principal)}/${request.key}`;
      if (running.has(id)) {
        return { kind: 'in-flight' };
      }
      const stored = records.get(id);
      if (stored !== undefined) {
        return sameBytes(stored.fingerprint, request.fingerprint)
          ? { kind: 'replayed', response: stored.response }
          : { kind: 'key-reused' };
      }
      running.add(id);
      try {
        const response = await withOrgTransaction(pretendPool, request.scope.orgId, work, options);
        records.set(id, { fingerprint: request.fingerprint, response });
        return { kind: 'completed', response };
      } finally {
        running.delete(id);
      }
    },
  };
}

/** A context for one example user in one example organization. */
export function anExampleContext(ids: IdGenerator): RequestContext {
  return {
    orgId: OrgId.generate(ids),
    principal: { kind: 'user', userId: UserId.generate(ids) },
  };
}

/** Write dependencies where every request acts as `context`. */
export function exampleWriteDeps(context: RequestContext): WriteDeps {
  return {
    requestContextOf: () => Promise.resolve(ok({ ...context, role: 'admin' as const })),
    idempotentWrites: inMemoryIdempotentWrites(),
  };
}
