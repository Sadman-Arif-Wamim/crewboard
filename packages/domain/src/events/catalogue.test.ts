import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { checkNewEvent, eventType, upcastEvent } from './catalogue.ts';
import { exampleCatalogue } from './test-support.ts';

const type = 'example.member_joined';
const userId = '01936d8a-0000-7000-8000-000000000002';
const latest = { member: { user_id: userId, role: 'owner' } };

describe('checkNewEvent', () => {
  it('accepts the latest version with a valid payload', () => {
    expect(checkNewEvent(exampleCatalogue, { type, version: 3, payload: latest })).toEqual({
      ok: true,
      value: undefined,
    });
  });

  it.each(['example.unknown', 'constructor', 'toString'])('refuses the unknown type %s', (name) => {
    expect(checkNewEvent(exampleCatalogue, { type: name, version: 1, payload: {} })).toMatchObject({
      ok: false,
      error: { code: 'UnknownEventType', type: name },
    });
  });

  it.each([1, 2, 4])('refuses version %i when the latest is 3', (version) => {
    expect(checkNewEvent(exampleCatalogue, { type, version, payload: latest })).toMatchObject({
      ok: false,
      error: {
        code: 'EventVersionNotLatest',
        type,
        version,
        latestVersion: 3,
      },
    });
  });

  it.each([
    ['a missing field', { member: { user_id: userId } }, 'payload.member.role'],
    [
      'a field of the wrong type',
      { member: { user_id: 7, role: 'owner' } },
      'payload.member.user_id',
    ],
    ['an unknown key', { ...latest, title: 'Example' }, 'payload'],
    ['a payload that is not an object', ['owner'], 'payload'],
  ])('refuses a payload with %s', (_case, payload, path) => {
    expect(checkNewEvent(exampleCatalogue, { type, version: 3, payload })).toMatchObject({
      ok: false,
      error: { code: 'InvalidEventPayload', path },
    });
  });

  it('names array positions in the path', () => {
    const catalogue = { 'example.listed': eventType(z.strictObject({ ids: z.array(z.string()) })) };
    const result = checkNewEvent(catalogue, {
      type: 'example.listed',
      version: 1,
      payload: { ids: ['a', 2] },
    });
    expect(result).toMatchObject({ ok: false, error: { path: 'payload.ids[1]' } });
  });
});

describe('upcastEvent', () => {
  it('runs every upcaster in order from version 1', () => {
    expect(
      upcastEvent(exampleCatalogue, { type, version: 1, payload: { user_id: userId } }),
    ).toEqual({
      ok: true,
      value: { type, version: 3, payload: { member: { user_id: userId, role: 'member' } } },
    });
  });

  it('runs only the upcasters after the stored version', () => {
    const stored = { user_id: userId, role: 'owner' };
    expect(upcastEvent(exampleCatalogue, { type, version: 2, payload: stored })).toEqual({
      ok: true,
      value: { type, version: 3, payload: latest },
    });
  });

  it('returns a latest-version event as parsed', () => {
    expect(upcastEvent(exampleCatalogue, { type, version: 3, payload: latest })).toEqual({
      ok: true,
      value: { type, version: 3, payload: latest },
    });
  });

  it('leaves the stored payload unchanged', () => {
    const stored = { user_id: userId };
    upcastEvent(exampleCatalogue, { type, version: 1, payload: stored });
    expect(stored).toEqual({ user_id: userId });
  });

  it.each([0, 4, 1.5])('refuses the unknown version %d', (version) => {
    expect(upcastEvent(exampleCatalogue, { type, version, payload: latest })).toMatchObject({
      ok: false,
      error: { code: 'UnknownEventVersion', type, version },
    });
  });

  it('refuses an unknown type', () => {
    expect(
      upcastEvent(exampleCatalogue, { type: 'constructor', version: 1, payload: {} }),
    ).toMatchObject({ ok: false, error: { code: 'UnknownEventType' } });
  });

  it('refuses a stored payload that fails its own version schema', () => {
    expect(
      upcastEvent(exampleCatalogue, { type, version: 1, payload: { user: userId } }),
    ).toMatchObject({ ok: false, error: { code: 'InvalidEventPayload', path: 'payload.user_id' } });
  });
});

describe('eventType', () => {
  it('counts versions from 1', () => {
    expect(exampleCatalogue[type].latestVersion).toBe(3);
  });
});
