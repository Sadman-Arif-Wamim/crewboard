import { describe, expect, it } from 'vitest';
import { applyEdits } from './steps.ts';

describe('applyEdits', () => {
  it('makes edits one after the other, taking the replacement as it is written', () => {
    const edits = [
      { find: 'one', replace: '$& two' },
      { find: 'two', replace: 'three' },
    ];
    expect(applyEdits('one\n', edits)).toEqual({ text: '$& three\n' });
  });

  it.each([
    ['is missing', 'b', 'b', 'is not in the file'],
    ['is empty', '', 'b', 'is not in the file'],
    ['is there twice, overlapping', 'aa', 'b', 'more than once'],
    ['is replaced by itself', 'aaa', 'aaa', 'change nothing'],
  ])('refuses a passage that %s', (_what, find, replace, why) => {
    const result = applyEdits('aaa', [{ find, replace }]);
    expect('problem' in result ? result.problem : '').toContain(why);
  });
});
