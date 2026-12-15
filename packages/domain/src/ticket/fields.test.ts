import { describe, expect, it } from 'vitest';
import {
  lanes,
  maxTicketDescriptionLength,
  parseLane,
  parseTicketDescription,
  parseTicketTitle,
} from './fields.ts';

describe('parseTicketTitle', () => {
  it('follows the name rules: trimmed and normalized to NFC', () => {
    expect(parseTicketTitle('  Résumé upload ')).toEqual({
      ok: true,
      value: 'Résumé upload',
    });
  });

  it('refuses a title over 200 characters with InvalidName for the ticket title', () => {
    expect(parseTicketTitle('a'.repeat(201))).toMatchObject({
      ok: false,
      error: { code: 'InvalidName', field: 'ticketTitle' },
    });
  });
});

describe('parseTicketDescription', () => {
  it('keeps tabs and line breaks inside, and trims the space around it', () => {
    expect(parseTicketDescription('\n Steps:\r\n\t1. Open the board\n ')).toEqual({
      ok: true,
      value: 'Steps:\r\n\t1. Open the board',
    });
  });

  it('normalizes to NFC', () => {
    expect(parseTicketDescription('Résumé')).toEqual({ ok: true, value: 'Résumé' });
  });

  it('accepts an empty description', () => {
    expect(parseTicketDescription('  ')).toEqual({ ok: true, value: '' });
  });

  it('accepts exactly the longest length, counting characters rather than UTF-16 units', () => {
    const emoji = '\u{1F600}'.repeat(maxTicketDescriptionLength);
    expect(parseTicketDescription(emoji)).toEqual({ ok: true, value: emoji });
  });

  it.each([
    ['too long', 'a'.repeat(maxTicketDescriptionLength + 1)],
    ['holding a NUL character', 'nul\u0000here'],
    ['holding an escape character', 'colour\u001b[31m'],
    ['holding a C1 control character', 'next\u0085line'],
  ])('refuses a description that is %s', (_case, input) => {
    expect(parseTicketDescription(input)).toEqual({
      ok: false,
      error: {
        code: 'InvalidTicketDescription',
        message: `The ticket description must be at most ${String(maxTicketDescriptionLength)} characters, without control characters other than tabs and line breaks.`,
      },
    });
  });
});

describe('parseLane', () => {
  it('has exactly the lanes backend, frontend, infra and docs, and no QA lane', () => {
    expect(lanes).toEqual(['backend', 'frontend', 'infra', 'docs']);
  });

  it.each(lanes)('accepts the lane %s', (lane) => {
    expect(parseLane(lane)).toEqual({ ok: true, value: lane });
  });

  it.each([
    ['QA, which is a pipeline stage', 'qa'],
    ['the empty string', ''],
    ['another case', 'Backend'],
    ['surrounding spaces', ' backend '],
    ['an inherited property name', 'constructor'],
  ])('refuses %s', (_case, lane) => {
    expect(parseLane(lane)).toEqual({
      ok: false,
      error: {
        code: 'UnknownLane',
        message: `There is no lane named ${JSON.stringify(lane)}. Choose one of: backend, frontend, infra, docs.`,
      },
    });
  });
});
