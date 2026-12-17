import { OrgId, RunId, RunnerId, UserId } from '@crewboard/kernel';
import {
  createManualClock,
  createSeededIdGenerator,
  createSeededRandom,
} from '@crewboard/kernel/testing';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { canonicalJson, checkStorableJson } from '../events/json.ts';
import {
  decideRepeat,
  lockNameOf,
  parseStoredHeaders,
  pickReplayableHeaders,
  principalColumns,
  requestFingerprint,
  type RecordedResponse,
  type ReplayableHeaders,
} from './records.ts';

const ids = createSeededIdGenerator(
  createManualClock({ startEpochMs: 1_796_000_000_000 }),
  createSeededRandom(12),
);
const orgId = OrgId.generate(ids);
const userId = UserId.generate(ids);
const runId = RunId.generate(ids);
const runnerId = RunnerId.generate(ids);

function fingerprintOf(method: string, path: string, body: unknown): Uint8Array {
  const fingerprint = requestFingerprint({ method, path, body });
  if (!fingerprint.ok) {
    throw new Error(fingerprint.error.message);
  }
  return fingerprint.value;
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

describe('requestFingerprint', () => {
  it('is 32 bytes', () => {
    expect(fingerprintOf('POST', '/tickets', { title: 'Example' })).toHaveLength(32);
  });

  it('ignores the order of object keys', () => {
    expect(hex(fingerprintOf('POST', '/tickets', { a: 1, b: [1, 2] }))).toBe(
      hex(fingerprintOf('POST', '/tickets', { b: [1, 2], a: 1 })),
    );
  });

  it('ignores the case of the method', () => {
    expect(hex(fingerprintOf('post', '/tickets', {}))).toBe(
      hex(fingerprintOf('POST', '/tickets', {})),
    );
  });

  it('treats a missing body like a null body', () => {
    expect(hex(fingerprintOf('DELETE', '/tickets/1', undefined))).toBe(
      hex(fingerprintOf('DELETE', '/tickets/1', null)),
    );
  });

  it.each([
    ['method', ['PUT', '/tickets', { title: 'A' }]],
    ['path', ['POST', '/projects', { title: 'A' }]],
    ['query', ['POST', '/tickets?draft=true', { title: 'A' }]],
    ['body', ['POST', '/tickets', { title: 'B' }]],
  ] as const)('changes with the %s', (_part, [method, path, body]) => {
    expect(hex(fingerprintOf(method, path, body))).not.toBe(
      hex(fingerprintOf('POST', '/tickets', { title: 'A' })),
    );
  });

  it('gives different requests different fingerprints', () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.jsonValue(), (left, right) => {
        const leftJson = checkStorableJson(left);
        const rightJson = checkStorableJson(right);
        fc.pre(leftJson.ok && rightJson.ok);
        // Values with the same canonical form are the same request, so only others must differ.
        fc.pre(canonicalJson(leftJson.value) !== canonicalJson(rightJson.value));
        expect(hex(fingerprintOf('POST', '/x', left))).not.toBe(
          hex(fingerprintOf('POST', '/x', right)),
        );
      }),
    );
  });

  it('refuses a body that cannot be canonicalized', () => {
    expect(
      requestFingerprint({ method: 'POST', path: '/x', body: { title: 'a\u0000b' } }),
    ).toMatchObject({
      ok: false,
      error: { code: 'UnfingerprintableBody' },
    });
  });
});

describe('principalColumns', () => {
  it('stores a user by its user ID', () => {
    expect(principalColumns({ kind: 'user', userId })).toEqual({ kind: 'user', id: userId });
  });

  it('stores an agent by its run ID', () => {
    expect(principalColumns({ kind: 'agent', runId })).toEqual({ kind: 'agent', id: runId });
  });

  it('stores a runner by its runner ID', () => {
    expect(principalColumns({ kind: 'runner', runnerId })).toEqual({
      kind: 'runner',
      id: runnerId,
    });
  });
});

describe('lockNameOf', () => {
  it('differs between principals that choose the same key', () => {
    expect(lockNameOf({ orgId, principal: { kind: 'user', userId } }, 'k')).not.toBe(
      lockNameOf({ orgId, principal: { kind: 'agent', runId } }, 'k'),
    );
  });
});

describe('replayable headers', () => {
  it('keeps only allowlisted headers', () => {
    // Safe: a caller that broke the type must still not get other headers stored.
    const headers = { location: '/tickets/1', 'set-cookie': 'example=1' } as ReplayableHeaders;
    expect(pickReplayableHeaders(headers)).toEqual({ location: '/tickets/1' });
  });

  it('reads stored allowlisted headers back', () => {
    expect(parseStoredHeaders({ location: '/tickets/1' })).toEqual({ location: '/tickets/1' });
    expect(parseStoredHeaders({})).toEqual({});
  });

  it.each([[{ 'set-cookie': 'example=1' }], [{ location: 1 }], [[]], [null]])(
    'refuses stored headers %j',
    (stored) => {
      expect(() => parseStoredHeaders(stored)).toThrow();
    },
  );
});

describe('decideRepeat', () => {
  const response: RecordedResponse = {
    status: 201,
    headers: { location: '/tickets/1' },
    body: { id: 1 },
  };
  const fingerprint = fingerprintOf('POST', '/tickets', { title: 'A' });

  it('replays the stored response for the same request', () => {
    expect(
      decideRepeat({ fingerprint, response }, fingerprintOf('POST', '/tickets', { title: 'A' })),
    ).toEqual({
      kind: 'replayed',
      response,
    });
  });

  it('refuses a different request with the same key', () => {
    expect(
      decideRepeat({ fingerprint, response }, fingerprintOf('POST', '/tickets', { title: 'B' })),
    ).toEqual({
      kind: 'key-reused',
    });
  });
});
