// A review as the ticket panel shows it (ADR 0036). Diffs, file names, comments and summaries come
// from an agent's work or a person's typing: untrusted text, rendered only as React text nodes,
// never as HTML. Characters that would hide or reorder what a person reads are shown by name.
import { queryOptions } from '@tanstack/react-query';
import type { Api, Review, ReviewPlace } from './api.ts';
import type { NameOf } from './people.ts';

export function ticketReviewQueryKey(organizationId: string, projectId: string, ticketId: string) {
  return ['ticket-review', organizationId, projectId, ticketId] as const;
}

/** A ticket's latest review, or null when it was never reviewed. */
export function ticketReviewQuery(
  api: Api,
  organizationId: string,
  projectId: string,
  ticketId: string,
) {
  return queryOptions({
    queryKey: ticketReviewQueryKey(organizationId, projectId, ticketId),
    queryFn: () => api.ticketReview(organizationId, projectId, ticketId),
  });
}

/** A review's diff. Its commits never change, so neither does it: it is read once. */
export function reviewDiffQuery(api: Api, place: ReviewPlace) {
  return queryOptions({
    queryKey: ['review-diff', place.organizationId, place.reviewId] as const,
    queryFn: () => api.reviewDiff(place),
    staleTime: Infinity,
  });
}

/**
 * Characters a person cannot see, or that change the order of what they read: control
 * characters but tab and newline, bidirectional controls (the "Trojan Source" attack), zero-width
 * characters, the soft hyphen, and line and paragraph separators.
 */
const hidden =
  // eslint-disable-next-line no-control-regex -- finding control characters is the point.
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]/gu;

/** `text` with each hidden character shown as its code point, such as ⟨U+202E⟩. */
export function visibleText(text: string): string {
  return text.replace(
    hidden,
    (character) =>
      `⟨U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}⟩`,
  );
}

/** Whether `text` holds a character `visibleText` shows by name. */
export function hasHiddenCharacters(text: string): boolean {
  hidden.lastIndex = 0;
  const found = hidden.test(text);
  hidden.lastIndex = 0;
  return found;
}

export type PatchLineKind = 'header' | 'hunk' | 'added' | 'removed' | 'context' | 'note';

export interface PatchLine {
  readonly kind: PatchLineKind;
  /** The line as git printed it, its sign included, with hidden characters shown by name. */
  readonly text: string;
}

/**
 * A file's patch, line by line. Before its first hunk every line is a header; after it, a line's
 * first character says what it is.
 */
export function patchLines(patch: string): readonly PatchLine[] {
  const lines = patch.endsWith('\n') ? patch.slice(0, -1).split('\n') : patch.split('\n');
  let inHunk = false;
  return lines.map((line): PatchLine => {
    const text = visibleText(line);
    if (line.startsWith('@@')) {
      inHunk = true;
      return { kind: 'hunk', text };
    }
    if (!inHunk) {
      return { kind: 'header', text };
    }
    switch (line.charAt(0)) {
      case '+':
        return { kind: 'added', text };
      case '-':
        return { kind: 'removed', text };
      case '\\':
        return { kind: 'note', text };
      default:
        return { kind: 'context', text };
    }
  });
}

/** What a review's state means for the person looking at it, in words. */
export function reviewStateWords(review: Review, nameOf: NameOf): string {
  switch (review.status) {
    case 'open':
      return 'Waiting for a person to review this change.';
    case 'closed':
      return 'This review closed without a decision.';
    case 'decided': {
      const who = nameOf(review.decision?.decided_by ?? '');
      return review.decision?.kind === 'approved'
        ? `${who} approved this change.`
        : `${who} asked for changes.`;
    }
  }
}

/** A commit as people read it: its first 12 characters. */
export function shortCommit(commit: string): string {
  return commit.slice(0, 12);
}
