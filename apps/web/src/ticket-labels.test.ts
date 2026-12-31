import { describe, expect, it } from 'vitest';
import {
  checkLabel,
  maxLabelLength,
  projectLabels,
  refusalOfLabel,
  sameLabelAs,
} from './ticket-labels.ts';

describe('projectLabels', () => {
  it('lists each label once, in order whatever its case', () => {
    expect(
      projectLabels([{ labels: ['bug', 'UI'] }, { labels: [] }, { labels: ['API', 'bug'] }]),
    ).toEqual(['API', 'bug', 'UI']);
  });
});

describe('sameLabelAs', () => {
  it('ignores case, as the server does', () => {
    expect(['Bug', 'bugs'].map(sameLabelAs('bug'))).toEqual([true, false]);
  });
});

describe('checkLabel', () => {
  it('accepts a label at its limit, and explains the others', () => {
    expect(checkLabel('🐛'.repeat(maxLabelLength))).toBeUndefined();
    expect(checkLabel('')).toBe('Type a label first.');
    expect(checkLabel('..')).toBe('A label needs more than dots.');
    expect(checkLabel('v1.0')).toBeUndefined();
    expect(checkLabel('x'.repeat(maxLabelLength + 1))).toBe('Keep a label to 30 characters.');
  });
});

describe('refusalOfLabel', () => {
  it.each([
    ['LabelLimitReached', 'At most 10.', 'At most 10.'],
    ['InvalidLabel', undefined, 'That label can’t be added.'],
    ['TicketNotFound', 'x', 'This ticket no longer exists.'],
    [undefined, undefined, 'The label wasn’t changed. Try again.'],
  ])('explains %s', (code, detail, words) => {
    const refusal = {
      ...{ kind: 'refused' as const, status: 409 },
      ...(code === undefined ? {} : { code }),
      ...(detail === undefined ? {} : { detail }),
    };
    expect(refusalOfLabel(refusal)).toBe(words);
  });
});
