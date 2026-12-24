export const ROW_HEIGHT = 28;
const OVERSCAN = 20;

export interface VisibleRange {
  /** Rows to draw, from `start` up to but not including `end`. */
  start: number;
  end: number;
  /** Height of the rows above `start`. */
  offsetTop: number;
  totalHeight: number;
}

/** Picks the rows to draw for a scroll position, plus some extra on both sides. */
export function visibleRange(
  count: number,
  rowHeight: (index: number) => number,
  scrollTop: number,
  viewportHeight: number,
): VisibleRange {
  let totalHeight = 0;
  for (let i = 0; i < count; i++) totalHeight += rowHeight(i);

  const top = Math.max(0, Math.min(scrollTop, totalHeight - viewportHeight));
  let first = 0;
  let offsetTop = 0;
  while (first < count && offsetTop + rowHeight(first) <= top) offsetTop += rowHeight(first++);

  let last = first;
  let bottom = offsetTop;
  while (last < count && bottom < top + viewportHeight) bottom += rowHeight(last++);

  const start = Math.max(0, first - OVERSCAN);
  for (let i = start; i < first; i++) offsetTop -= rowHeight(i);
  return { start, end: Math.min(count, last + OVERSCAN), offsetTop, totalHeight };
}
