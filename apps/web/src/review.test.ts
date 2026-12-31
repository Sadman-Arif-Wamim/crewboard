import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Review } from './api.ts';
import {
  hasHiddenCharacters,
  patchLines,
  reviewStateWords,
  shortCommit,
  visibleText,
} from './review.ts';

describe('visibleText', () => {
  it('names bidirectional controls, zero-width characters and other controls', () => {
    expect(visibleText('admin\u202E\u2066txt.exe')).toBe('admin⟨U+202E⟩⟨U+2066⟩txt.exe');
    expect(visibleText('a\u200Bb\uFEFFc\u00ADd')).toBe('a⟨U+200B⟩b⟨U+FEFF⟩c⟨U+00AD⟩d');
    expect(visibleText('bell\u0007 and\r')).toBe('bell⟨U+0007⟩ and⟨U+000D⟩');
  });

  it('leaves tabs, newlines, markup and ordinary text as they are', () => {
    expect(visibleText('\t<script>alert("x")</script>\nünïcode 中文 🙂')).toBe(
      '\t<script>alert("x")</script>\nünïcode 中文 🙂',
    );
  });

  it('leaves nothing hidden, and changes text with nothing hidden not at all', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary' }), (text) => {
        const shown = visibleText(text);
        expect(hasHiddenCharacters(shown)).toBe(false);
        if (!hasHiddenCharacters(text)) {
          expect(shown).toBe(text);
        }
      }),
    );
  });
});

describe('patchLines', () => {
  it('tells headers, hunks, changes and notes apart', () => {
    const patch = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,2 +1,2 @@',
      ' same',
      '-old',
      '+new \u202E',
      '\\ No newline at end of file',
      '',
    ].join('\n');

    expect(patchLines(patch)).toEqual([
      { kind: 'header', text: 'diff --git a/a.ts b/a.ts' },
      { kind: 'header', text: '--- a/a.ts' },
      { kind: 'header', text: '+++ b/a.ts' },
      { kind: 'hunk', text: '@@ -1,2 +1,2 @@' },
      { kind: 'context', text: ' same' },
      { kind: 'removed', text: '-old' },
      { kind: 'added', text: '+new ⟨U+202E⟩' },
      { kind: 'note', text: '\\ No newline at end of file' },
    ]);
  });

  it('keeps a binary file’s patch as headers', () => {
    expect(patchLines('diff --git a/x b/x\nBinary files a/x and b/x differ\n')).toEqual([
      { kind: 'header', text: 'diff --git a/x b/x' },
      { kind: 'header', text: 'Binary files a/x and b/x differ' },
    ]);
  });
});

describe('reviewStateWords', () => {
  const review: Review = {
    id: 'r',
    ticket_id: 't',
    ticket_key: 'DEMO-1',
    stage: 'review',
    status: 'decided',
    run_id: null,
    commit: 'c'.repeat(40),
    base_commit: 'b'.repeat(40),
    opened_at: '2027-01-15T08:00:00.000Z',
    decision: {
      kind: 'approved',
      comment: null,
      decided_by: 'me',
      decided_at: '2027-01-15T08:01:00.000Z',
    },
    closed_at: null,
  };

  const nameOf = (id: string) => (id === 'me' ? 'You' : id === 'ben' ? 'Ben Example' : 'Someone');

  it('says who decided what, by name', () => {
    expect(reviewStateWords(review, nameOf)).toBe('You approved this change.');
    const decision = {
      kind: 'changes_requested',
      comment: 'Add a test.',
      decided_by: 'ben',
    } as const;
    const decided_at = '2027-01-15T08:01:00.000Z';
    expect(reviewStateWords({ ...review, decision: { ...decision, decided_at } }, nameOf)).toBe(
      'Ben Example asked for changes.',
    );
    expect(reviewStateWords({ ...review, status: 'open', decision: null }, nameOf)).toBe(
      'Waiting for a person to review this change.',
    );
  });

  it('shortens a commit to 12 characters', () => {
    expect(shortCommit(review.commit)).toBe('cccccccccccc');
  });
});
