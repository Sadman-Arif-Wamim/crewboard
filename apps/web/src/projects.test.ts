import { describe, expect, it } from 'vitest';
import {
  checkProject,
  isSettingUp,
  normalizeProjectKey,
  refusalOfCreate,
  suggestProjectKey,
} from './projects.ts';

describe('suggestProjectKey', () => {
  it.each([
    ['Checkout service', 'CS'],
    ['docs-site', 'DS'],
    ['Checkout', 'CHECKOUT'],
    ['Payments platform team', 'PPT'],
    ['International shipping', 'IS'],
    ['Interoperability', 'INTEROPERA'],
    // Initials that would start with a digit lose it, and one letter is too short a key.
    ['2024 roadmap', ''],
    ['3D printer', ''],
    ['A', ''],
    ['', ''],
    ['  ', ''],
    ['Café crème', 'CC'],
  ])('suggests a key for %j: %j', (name, key) => {
    expect(suggestProjectKey(name)).toBe(key);
  });
});

describe('normalizeProjectKey', () => {
  it('trims and uppercases, as the server stores keys', () => {
    expect(normalizeProjectKey('  crew1 ')).toBe('CREW1');
  });
});

describe('checkProject', () => {
  it('accepts a name and a key the server would', () => {
    expect(checkProject({ name: 'Checkout service', key: 'cs' })).toEqual({});
  });

  it.each([
    ['', 'Enter a name.'],
    ['   ', 'Enter a name.'],
    ['x'.repeat(201), 'Use at most 200 characters.'],
  ])('refuses the name %j', (name, message) => {
    expect(checkProject({ name, key: 'CS' })).toEqual({ name: message });
  });

  it('counts characters, not UTF-16 units, as the server does', () => {
    expect(checkProject({ name: '🚀'.repeat(200), key: 'CS' })).toEqual({});
  });

  it.each(['C', '1CS', 'C-S', 'ABCDEFGHIJK', ''])('refuses the key %j', (key) => {
    expect(checkProject({ name: 'Checkout', key })).toEqual({
      key: 'Use 2 to 10 letters and digits, starting with a letter.',
    });
  });
});

describe('isSettingUp', () => {
  it('is true until the repository is ready', () => {
    expect(isSettingUp({ repository_status: 'setting_up' })).toBe(true);
    expect(isSettingUp({ repository_status: 'ready' })).toBe(false);
  });
});

describe('refusalOfCreate', () => {
  it('puts a taken key on the key field', () => {
    expect(refusalOfCreate({ kind: 'refused', status: 409, code: 'ProjectKeyTaken' })).toEqual({
      field: 'key',
      message: 'Another project already uses this key. Choose another.',
    });
  });

  it.each([
    ['InvalidProjectKey', 'key'],
    ['InvalidName', 'name'],
  ])('puts %s on the %s field with the server’s words', (code, field) => {
    expect(
      refusalOfCreate({ kind: 'refused', status: 422, code, detail: 'The server explains.' }),
    ).toEqual({ field, message: 'The server explains.' });
  });

  it('shows anything else for the whole form', () => {
    expect(
      refusalOfCreate({ kind: 'refused', status: 422, code: 'UnknownSeed', detail: 'No seed.' }),
    ).toEqual({ message: 'No seed.' });
    expect(refusalOfCreate({ kind: 'refused', status: 409 })).toEqual({
      message: 'The project couldn’t be created. Try again.',
    });
  });
});
