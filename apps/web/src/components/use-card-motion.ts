import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { BoardColumn } from '../board.ts';
import { durationMs, shifts, type Point } from '../flip.ts';

/**
 * Glides cards from where they were to where they are when the columns change. A card that
 * changes column is a new element, so if it held the focus, the new one takes it back.
 */
export function useCardMotion({
  columns,
  container,
  cards,
  focused,
}: {
  readonly columns: readonly BoardColumn[];
  /** The columns' box, positioned, so the cards' offsets are measured from it. */
  readonly container: RefObject<HTMLElement | null>;
  /** Each ticket's link, by ticket ID. */
  readonly cards: RefObject<ReadonlyMap<string, HTMLElement>>;
  /** The ticket whose link holds the focus, if one does. */
  readonly focused: RefObject<string | undefined>;
}): void {
  const last = useRef<{ columns: readonly BoardColumn[]; places: ReadonlyMap<string, Point> }>(
    undefined,
  );

  useLayoutEffect(() => {
    const places = new Map<string, Point>();
    const elements = new Map<string, HTMLElement>();
    for (const [id, link] of cards.current) {
      const card = link.closest('article');
      if (card !== null) {
        elements.set(id, card);
        // Offsets, unlike bounding boxes, ignore scrolling and a motion still running.
        places.set(id, { x: card.offsetLeft, y: card.offsetTop });
      }
    }
    const before = last.current;
    last.current = { columns, places };
    if (before === undefined || before.columns === columns || container.current === null) {
      return;
    }
    if (focused.current !== undefined && document.activeElement === document.body) {
      cards.current.get(focused.current)?.focus({ preventScroll: true });
    }
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return;
    }
    const style = getComputedStyle(container.current);
    const duration = durationMs(style.getPropertyValue('--motion-move'));
    const easing = style.getPropertyValue('--motion-easing').trim() || 'ease';
    for (const { id, dx, dy } of shifts(before.places, places)) {
      elements
        .get(id)
        ?.animate(
          [{ transform: `translate(${String(dx)}px, ${String(dy)}px)` }, { transform: 'none' }],
          { duration, easing },
        );
    }
  });
}
