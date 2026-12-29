import { describe, expect, it } from 'vitest';
import type { Review } from './api.ts';
import {
  checkComment,
  confirmedWords,
  decisionToSend,
  maxCommentLength,
  refusalMessage,
} from './review-decision.ts';

const commit = 'c'.repeat(40);

describe('decisionToSend', () => {
  let keys = 0;
  const newKey = () => {
    keys += 1;
    return `example-key-${String(keys)}`;
  };

  it('keeps the key when the same choice is sent again, so a retry never decides twice', () => {
    const first = decisionToSend(undefined, { kind: 'approve', commit }, newKey);
    const again = decisionToSend(first, { kind: 'approve', commit }, newKey);
    expect(again).toBe(first);
  });

  it('gives any other choice a key of its own', () => {
    const approve = decisionToSend(undefined, { kind: 'approve', commit }, newKey);
    const changes = decisionToSend(
      approve,
      { kind: 'request-changes', commit, comment: 'More tests.' },
      newKey,
    );
    const otherComment = decisionToSend(
      changes,
      { kind: 'request-changes', commit, comment: 'Fewer tests.' },
      newKey,
    );
    const otherCommit = decisionToSend(
      approve,
      { kind: 'approve', commit: 'd'.repeat(40) },
      newKey,
    );
    expect(new Set([approve.key, changes.key, otherComment.key, otherCommit.key]).size).toBe(4);
  });
});

describe('checkComment', () => {
  it('asks for words, at most as many as the server takes', () => {
    expect(checkComment('  \n')).toBe('Say what to change.');
    expect(checkComment('🙂'.repeat(maxCommentLength))).toBeUndefined();
    expect(checkComment('a'.repeat(maxCommentLength + 1))).toBe('Keep it to 4000 characters.');
  });
});

describe('confirmedWords', () => {
  const open: Review = {
    id: 'r',
    ticket_id: 't',
    ticket_key: 'DEMO-1',
    stage: 'review',
    status: 'open',
    run_id: null,
    commit,
    base_commit: 'b'.repeat(40),
    opened_at: '2027-01-15T08:00:00.000Z',
    decision: null,
    closed_at: null,
  };
  const decided = (kind: 'approved' | 'changes_requested'): Review => ({
    ...open,
    status: 'decided',
    decision: {
      kind,
      comment: kind === 'approved' ? null : 'More tests.',
      decided_by: 'u',
      decided_at: '2027-01-15T08:01:00.000Z',
    },
  });

  it('names only a decision the server recorded', () => {
    expect(confirmedWords(open)).toBeUndefined();
    expect(confirmedWords(decided('approved'))).toBe('Approved');
    expect(confirmedWords(decided('changes_requested'))).toBe('Changes requested');
  });
});

describe('refusalMessage', () => {
  it('explains each refusal, and anything else as not recorded', () => {
    expect(refusalMessage({ kind: 'refused', status: 409, code: 'ReviewCommitMismatch' })).toMatch(
      /work changed/,
    );
    expect(refusalMessage({ kind: 'refused', status: 409, code: 'ReviewClosed' })).toMatch(
      /no longer open/,
    );
    expect(
      refusalMessage({
        kind: 'refused',
        status: 422,
        code: 'InvalidReviewComment',
        detail: 'A comment holds at most 4000 characters.',
      }),
    ).toBe('A comment holds at most 4000 characters.');
    expect(refusalMessage({ kind: 'refused', status: 404 })).toBe(
      'The decision wasn’t recorded. Try again.',
    );
  });
});
