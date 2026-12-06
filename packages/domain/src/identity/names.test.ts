import { describe, expect, it } from 'vitest';
import { maxNameLength, parseDisplayName, parseOrganizationName } from './names.ts';

describe('parseDisplayName', () => {
  it('accepts a name and trims the space around it', () => {
    expect(parseDisplayName('  Example Person  ')).toEqual({ ok: true, value: 'Example Person' });
  });

  it('normalizes to NFC, so the same name is always stored the same way', () => {
    expect(parseDisplayName('René')).toEqual({ ok: true, value: 'René' });
  });

  it('counts characters, not UTF-16 units, against the limit', () => {
    const emoji = '\u{1F600}'.repeat(maxNameLength);
    expect(parseDisplayName(emoji)).toEqual({ ok: true, value: emoji });
  });

  it('accepts a name of exactly the longest length', () => {
    expect(parseDisplayName('a'.repeat(maxNameLength)).ok).toBe(true);
  });

  it.each([
    ['blank', '   '],
    ['empty', ''],
    ['too long', 'a'.repeat(maxNameLength + 1)],
    ['holding a newline', 'two\nlines'],
    ['holding a NUL character', 'nul\u0000name'],
  ])('refuses a name that is %s', (_case, input) => {
    expect(parseDisplayName(input)).toEqual({
      ok: false,
      error: {
        code: 'InvalidName',
        message: `The display name must be 1 to ${String(maxNameLength)} characters, without control characters.`,
        field: 'displayName',
      },
    });
  });
});

describe('parseOrganizationName', () => {
  it('accepts a name', () => {
    expect(parseOrganizationName(' Example Org ')).toEqual({ ok: true, value: 'Example Org' });
  });

  it('names the organization name in its error', () => {
    expect(parseOrganizationName('')).toEqual({
      ok: false,
      error: {
        code: 'InvalidName',
        message: `The organization name must be 1 to ${String(maxNameLength)} characters, without control characters.`,
        field: 'organizationName',
      },
    });
  });
});
