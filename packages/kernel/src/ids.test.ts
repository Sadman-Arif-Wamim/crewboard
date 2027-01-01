import fc from 'fast-check';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  ArtifactId,
  ImportId,
  InviteId,
  BriefId,
  ChallengeId,
  EventId,
  LeaseId,
  OrgId,
  PasskeyId,
  PlanProposalId,
  ProjectId,
  ReviewId,
  RunId,
  RunnerId,
  RunnerPairingId,
  StageJobId,
  SessionId,
  TicketId,
  UserId,
  parseUuid,
  type IdKind,
  type InvalidId,
  type Uuid,
} from './ids.ts';
import type { IdGenerator } from './ports.ts';
import { createManualClock, createSeededIdGenerator, createSeededRandom } from './testing.ts';

const validUuidV7 = '01936d8a-5b2c-7c3d-8e4f-0123456789ab';

function aSeededIdGenerator(seed = 1): IdGenerator {
  return createSeededIdGenerator(
    createManualClock({ startEpochMs: 1_733_300_000_000 }),
    createSeededRandom(seed),
  );
}

function aGeneratorReturning(value: string): IdGenerator {
  // Safe: simulates a broken IdGenerator implementation that ignores the Uuid contract.
  return { next: () => value as Uuid };
}

const idKinds: readonly (readonly [string, IdKind<string>])[] = [
  ['OrgId', OrgId],
  ['UserId', UserId],
  ['ProjectId', ProjectId],
  ['TicketId', TicketId],
  ['RunId', RunId],
  ['LeaseId', LeaseId],
  ['RunnerId', RunnerId],
  ['RunnerPairingId', RunnerPairingId],
  ['StageJobId', StageJobId],
  ['EventId', EventId],
  ['PasskeyId', PasskeyId],
  ['SessionId', SessionId],
  ['ChallengeId', ChallengeId],
  ['ArtifactId', ArtifactId],
  ['ImportId', ImportId],
  ['InviteId', InviteId],
  ['ReviewId', ReviewId],
  ['BriefId', BriefId],
  ['PlanProposalId', PlanProposalId],
];

describe('parseUuid', () => {
  it('accepts a lowercase UUIDv7', () => {
    expect(parseUuid(validUuidV7)).toEqual({ ok: true, value: validUuidV7 });
  });

  it.each([
    ['an uppercase UUID', validUuidV7.toUpperCase()],
    ['a UUIDv4', '01936d8a-5b2c-4c3d-8e4f-0123456789ab'],
    ['a variant nibble of 7', '01936d8a-5b2c-7c3d-7e4f-0123456789ab'],
    ['a variant nibble of c', '01936d8a-5b2c-7c3d-ce4f-0123456789ab'],
    ['missing hyphens', '01936d8a5b2c7c3d8e4f0123456789ab'],
    ['surrounding whitespace', ` ${validUuidV7}`],
    ['trailing characters', `${validUuidV7}0`],
    ['an empty string', ''],
  ])('rejects %s', (_, input) => {
    expect(parseUuid(input)).toEqual({
      ok: false,
      error: {
        code: 'InvalidId',
        message: 'Not a valid Uuid: expected a lowercase UUIDv7.',
        idKind: 'Uuid',
      },
    });
  });

  it.each([
    ['a number', 42],
    ['null', null],
    ['undefined', undefined],
    ['an object', { id: validUuidV7 }],
    ['an array holding a valid UUID, which a regex alone would accept', [validUuidV7]],
  ])('rejects %s', (_, input) => {
    expect(parseUuid(input).ok).toBe(false);
  });
});

describe.each(idKinds)('%s', (name, kind) => {
  it('parses a valid identifier', () => {
    expect(kind.parse(validUuidV7)).toEqual({ ok: true, value: validUuidV7 });
  });

  it('names its kind when it rejects input', () => {
    expect(kind.parse('not-an-id')).toEqual({
      ok: false,
      error: {
        code: 'InvalidId',
        message: `Not a valid ${name}: expected a lowercase UUIDv7.`,
        idKind: name,
      },
    });
  });

  it('generates identifiers that parse back to themselves', () => {
    const ids = aSeededIdGenerator();
    fc.assert(
      fc.property(fc.nat({ max: 20 }), (count) => {
        for (let index = 0; index < count; index += 1) {
          const id = kind.generate(ids);
          expect(kind.parse(id)).toEqual({ ok: true, value: id });
        }
      }),
    );
  });

  it('refuses to generate from a generator that breaks its contract', () => {
    expect(() => kind.generate(aGeneratorReturning('nope'))).toThrow(
      `The IdGenerator produced an invalid ${name}.`,
    );
  });
});

describe('branded identifiers', () => {
  it('cannot be created from a plain string or mixed with each other', () => {
    const ticketId = TicketId.generate(aSeededIdGenerator());
    // @ts-expect-error a plain string is not a TicketId.
    const fromString: TicketId = validUuidV7;
    // @ts-expect-error a TicketId is not a RunId.
    const mixed: RunId = ticketId;
    expect([fromString, mixed]).toHaveLength(2);
  });

  it('carry a literal error code', () => {
    expectTypeOf<InvalidId['code']>().toEqualTypeOf<'InvalidId'>();
  });
});
