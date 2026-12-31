/**
 * Characters nobody sees that text in some scripts and emoji still needs: the zero-width joiner and
 * non-joiner, and the selectors between a symbol's text and emoji looks.
 */
const joiners = /\u200C|\u200D|\uFE0E|\uFE0F/gu;

/**
 * Characters that would break a line, or that nobody sees: control, format and surrogate ones, the
 * line and paragraph separators, and those shown as nothing.
 */
const breaksOrHides = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/** `text` without the unseen characters a visible line may hold. */
export function withoutJoiners(text: string): string {
  return text.replace(joiners, '');
}

/**
 * Text of one visible line, normalized to NFC and trimmed: 1 to `maxLength` characters, in Unicode
 * code points, with no line break and nothing hidden. Undefined for any other text.
 */
export function visibleLine(input: string, maxLength: number): string | undefined {
  const line = input.normalize('NFC').trim();
  const seen = withoutJoiners(line);
  return seen.trim() === '' || breaksOrHides.test(seen) || Array.from(line).length > maxLength
    ? undefined
    : line;
}
