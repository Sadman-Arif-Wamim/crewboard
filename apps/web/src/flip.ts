// The arithmetic of the board's card motion (FLIP): where each card was, where it is now, and so
// which way it has to travel. The DOM is measured in use-card-motion.ts.

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** A card that is somewhere else now: how far back its old place lies from its new one. */
export interface Shift {
  readonly id: string;
  readonly dx: number;
  readonly dy: number;
}

/** The cards in both measurements that moved. A card new to the board has nowhere to come from. */
export function shifts(
  before: ReadonlyMap<string, Point>,
  after: ReadonlyMap<string, Point>,
): readonly Shift[] {
  return [...after].flatMap(([id, now]) => {
    const was = before.get(id);
    if (was === undefined || (was.x === now.x && was.y === now.y)) {
      return [];
    }
    return [{ id, dx: was.x - now.x, dy: was.y - now.y }];
  });
}

/** A CSS time such as `260ms` or `0.26s` in milliseconds; 0 for anything else. */
export function durationMs(value: string): number {
  const match = /^\s*(\d*\.?\d+)(ms|s)\s*$/.exec(value);
  if (match === null) {
    return 0;
  }
  return Number(match[1]) * (match[2] === 's' ? 1000 : 1);
}
