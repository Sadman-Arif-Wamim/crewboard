import { describe, expect, it } from 'vitest';
import { visibleLine } from './visible-line.ts';

describe('visibleLine', () => {
  it('trims and normalizes to NFC', () => {
    expect(visibleLine('  Re\u0301sume\u0301 ', 10)).toBe('Résumé');
  });

  it('counts characters, not UTF-16 units', () => {
    expect(visibleLine('\u{1F600}'.repeat(5), 5)).toBe('\u{1F600}'.repeat(5));
    expect(visibleLine('\u{1F600}'.repeat(6), 5)).toBeUndefined();
  });

  it('keeps the unseen characters that emoji and some scripts need', () => {
    expect(visibleLine('\u{1F469}\u200D\u{1F4BB} ships \u2764\uFE0F', 30)).toBe(
      '\u{1F469}\u200D\u{1F4BB} ships \u2764\uFE0F',
    );
  });

  it.each([
    ['blank', '  '],
    ['only unseen characters', '\u200D\uFE0F'],
    ['an unseen character around a space', '\u200D \u200D'],
    ['a line feed', 'one\ntwo'],
    ['a carriage return', 'one\rtwo'],
    ['a tab', 'one\ttwo'],
    ['a next-line character', 'one\u0085two'],
    ['a line separator', 'one\u2028two'],
    ['a paragraph separator', 'one\u2029two'],
    ['a zero-width space', 'one\u200Btwo'],
    ['a character that turns the direction', 'one\u202Etwo'],
    ['a soft hyphen', 'one\u00ADtwo'],
    ['a filler shown as nothing', '\u3164'],
    ['a tag character', 'one\u{E0041}two'],
    ['half a surrogate pair', 'one\uD83Dtwo'],
  ])('refuses %s', (_case, input) => {
    expect(visibleLine(input, 100)).toBeUndefined();
  });
});
