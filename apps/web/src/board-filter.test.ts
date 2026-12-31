import { describe, expect, it } from 'vitest';
import {
  hasLabels,
  hiddenWords,
  labelsInSearch,
  parseSearch,
  stringifySearch,
  toggledLabel,
} from './board-filter.ts';

describe('labelsInSearch', () => {
  it.each([
    [undefined, undefined],
    ['', undefined],
    [7, undefined],
    [[' ', {}], undefined],
    ['bug', ['bug']],
    [
      ['bug', ' api ', 'Bug'],
      ['bug', 'api'],
    ],
  ])('reads %j as %j', (value, labels) => {
    expect(labelsInSearch(value)).toEqual(labels);
  });

  it('stops at as many labels as a ticket can have', () => {
    expect(labelsInSearch(Array.from({ length: 50 }, (_, n) => `label ${String(n)}`))).toHaveLength(
      10,
    );
  });
});

describe('toggledLabel', () => {
  it('switches a label on and off, whatever its case', () => {
    expect(toggledLabel([], 'bug')).toEqual(['bug']);
    expect(toggledLabel(['bug'], 'api')).toEqual(['bug', 'api']);
    expect(toggledLabel(['bug', 'api'], 'Bug')).toEqual(['api']);
    expect(toggledLabel(['bug'], 'bug')).toBeUndefined();
  });
});

describe('hasLabels', () => {
  it('shows tickets that have every chosen label, and all of them without a filter', () => {
    const both = { labels: ['API', 'bug'] };
    const one = { labels: ['bug'] };
    expect([both, one].map(hasLabels(['bug', 'api']))).toEqual([true, false]);
    expect([both, one, { labels: [] }].every(hasLabels([]))).toBe(true);
  });
});

describe('hiddenWords', () => {
  it('counts what the filter hides', () => {
    expect([0, 1, 12].map(hiddenWords)).toEqual([
      'The filter hides no tickets.',
      '1 ticket is hidden.',
      '12 tickets are hidden.',
    ]);
  });
});

describe('parseSearch and stringifySearch', () => {
  it('keep every label as the text it is, and in the URL as one parameter each', () => {
    const search = { label: ['bug', '42', 'true', 'a&b=c', '50% front/end', '["x"]'] };
    const text = stringifySearch(search);
    expect(text).toMatch(/^\?label=bug&label=42&label=true&/);
    expect(parseSearch(text)).toEqual(search);
    expect(parseSearch('?label=42')).toEqual({ label: '42' });
  });

  it('keep a page to return to after signing in', () => {
    const search = { redirect: '/projects/p?label=bug&label=api' };
    expect(parseSearch(stringifySearch(search))).toEqual(search);
  });

  it('leave out what is not there', () => {
    expect(stringifySearch({ label: undefined, redirect: undefined })).toBe('');
    expect(parseSearch('')).toEqual({});
  });
});
