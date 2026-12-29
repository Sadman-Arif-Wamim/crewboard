import { describe, expect, it } from 'vitest';
import { parseProjectKey } from '../project/project.ts';
import { isTicketKey, ticketKey } from './ticket-key.ts';

function aProjectKey(text: string) {
  const key = parseProjectKey(text);
  if (!key.ok) {
    throw new Error(key.error.message);
  }
  return key.value;
}

describe('ticketKey', () => {
  it.each([
    ['DEMO', 12, 'DEMO-12'],
    ['A1', 1, 'A1-1'],
    ['EXAMPLEKEY', 2_147_483_647, 'EXAMPLEKEY-2147483647'],
  ])('joins the project’s key %s and the number %i', (project, number, key) => {
    expect(ticketKey(aProjectKey(project), number)).toBe(key);
    expect(isTicketKey(key)).toBe(true);
  });

  it.each([0, -1, 1.5, Number.NaN])('throws on %d, which no ticket can have', (number) => {
    expect(() => ticketKey(aProjectKey('DEMO'), number)).toThrow(RangeError);
  });
});

describe('isTicketKey', () => {
  it.each([
    ...['', 'DEMO', 'DEMO-', 'DEMO-0', 'DEMO-012', 'DEMO-1.5', '-12', '--amend', 'demo-12', 'D-1'],
    ...['1DEMO-2', 'EXAMPLEKEYS-1', 'DEMO-12345678901', 'DEMO-12\n', ' DEMO-12', 'DEMO-12: Add'],
  ])('refuses %j', (text) => {
    expect(isTicketKey(text)).toBe(false);
  });
});
